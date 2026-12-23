import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { DiffViewer, LightweightMarkdown, MarkdownRenderer } from "../markdown";
import { sanitizeImageSrc, sanitizeLinkHref } from "../markdownPipeline";
import { invokeCmd } from "../tauri";

function renderMd(content: string, className?: string): string {
  return renderToStaticMarkup(
    React.createElement(LightweightMarkdown, { content, className })
  );
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

describe("MarkdownRenderer / LightweightMarkdown", () => {
  it("exports LightweightMarkdown as an alias of MarkdownRenderer", () => {
    expect(LightweightMarkdown).toBe(MarkdownRenderer);
  });

  it("renders named Markdown links and plain URLs together in Chinese prose", () => {
    const content = "见[文档](docs.example.com/start)，或访问：https://example.com/a(b)?x=1，https://other.org/中文。";
    const html = renderMd(content);
    expect(stripTags(html)).toBe(content.replace("[文档](docs.example.com/start)", "文档"));
    expect([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "https://docs.example.com/start",
      "https://example.com/a(b)?x=1",
      "https://other.org/%E4%B8%AD%E6%96%87",
    ]);
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(3);
  });

  it("links bare domains and keeps explicit labels, code and filenames intact", () => {
    const html = renderMd([
      "example.dev/docs, [example.com，详情](https://other.org/文，档) and www.example.org。",
      "",
      "README.md ./local.md `example.com` [blocked](javascript:alert(1))",
      "",
      "```text\nhttps://example.com\n```",
    ].join("\n"));
    expect(html.match(/<a /g)).toHaveLength(3);
    expect(html).toContain('href="https://example.dev/docs"');
    expect(html).toContain('href="https://other.org/%E6%96%87%EF%BC%8C%E6%A1%A3"');
    expect(html).toContain(">example.com，详情</a>");
    expect(html).toContain(">www.example.org</a>。");
  });

  it("renders thematic breaks for ---, ***, ___, block <hr>, and <hr> followed by text without invalid inline <hr>", () => {
    const html = renderMd(
      [
        "Above",
        "",
        "---",
        "",
        "Middle",
        "",
        "***",
        "",
        "Bottom",
        "",
        "___",
        "",
        "<hr>",
        "",
        "<hr>",
        "Immediate **bold** after hr",
        "",
        "Inline <hr> stays escaped text.",
      ].join("\n")
    );
    const hrMatches = html.match(/<hr\s*\/?>/g) ?? [];
    expect(hrMatches.length).toBe(5);
    expect(html).not.toContain("<p>---</p>");
    expect(html).toContain("<p>Immediate <strong>bold</strong> after hr</p>");
    // Inline <hr> inside a paragraph must NOT emit invalid <p>...<hr>...</p>
    expect(html).toContain("<p>Inline &lt;hr&gt; stays escaped text.</p>");

    // <hr> followed immediately by 4-space indented code preserves the code block (LF & CRLF)
    for (const src of ["<hr>\n    indented_after_hr()", "<hr>\r\n    indented_after_hr()"]) {
      const hrCodeHtml = renderMd(src);
      expect(hrCodeHtml).toMatch(/<hr\s*\/?>/);
      expect(hrCodeHtml).toContain('class="marisa-md-codeblock"');
      const hrPre = /<pre[\s\S]*?<\/pre>/.exec(hrCodeHtml)?.[0] ?? "";
      expect(stripTags(hrPre).trim()).toBe("indented_after_hr()");
    }
  });

  it("renders GFM tables with alignment, inline formatting, <br> breaks, and scroll wrapper", () => {
    const md = [
      "| Name | Status | Score |",
      "| :--- | :---: | ---: |",
      "| **Alpha** | `ok`<br>line 2 | ~~10~~ 99 |",
      "| [Docs](https://example.com) | ready | 100 |",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain('class="marisa-md-table-wrap"');
    expect(html).toContain("<table>");
    expect(html).toContain("<thead>");
    expect(html).toContain("<tbody>");
    expect(html).toContain('style="text-align:left"');
    expect(html).toContain('style="text-align:center"');
    expect(html).toContain('style="text-align:right"');
    expect(html).toContain("<strong>Alpha</strong>");
    expect(html).toMatch(/<code>ok<\/code><br\s*\/?>\s*line 2/);
    expect(html).toContain("<del>10</del>");
    expect(html).toContain('href="https://example.com/"');
  });

  it("renders headings h1 through h6 and setext headings", () => {
    const md = [
      "# Heading 1",
      "## Heading 2",
      "### Heading 3",
      "#### Heading 4",
      "##### Heading 5",
      "###### Heading 6",
      "",
      "Setext H2",
      "---------",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain("<h1>Heading 1</h1>");
    expect(html).toContain("<h2>Heading 2</h2>");
    expect(html).toContain("<h3>Heading 3</h3>");
    expect(html).toContain("<h4>Heading 4</h4>");
    expect(html).toContain("<h5>Heading 5</h5>");
    expect(html).toContain("<h6>Heading 6</h6>");
    expect(html).toContain("<h2>Setext H2</h2>");
  });

  it("renders ordered, unordered, nested, and mixed GFM task lists", () => {
    const md = [
      "- outer",
      "  - inner",
      "",
      "3. third",
      "4. fourth",
      "",
      "- [ ] pending item",
      "- [x] completed item",
      "- plain sibling item",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain("<ul>");
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('class="contains-task-list"');
    expect(html).toContain('class="task-list-item"');
    expect(html).toContain("<li>plain sibling item</li>");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("disabled");
    expect(html).toContain("checked");
  });

  it("renders nested blockquotes, inline styles, escapes, and safe HTML including Markdown inside compact <details>", () => {
    const md = [
      "> Outer quote",
      "> > Nested **bold** *italic* ***both*** ~~strike~~ \\*escaped\\*",
      "",
      "Press <kbd>Cmd</kbd>+<kbd>K</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <mark>hi</mark>, <u>under</u>.",
      "",
      "<details>",
      "<summary>More `info`</summary>",
      "",
      "Inside **markdown** with `code`.",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Compact</summary>",
      "Compact **bold** and `code` and <script>x</script>",
      "</details>",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<del>strike</del>");
    expect(html).toContain("*escaped*");
    expect(html).toContain("<kbd>Cmd</kbd>");
    expect(html).toContain("<sub>2</sub>");
    expect(html).toContain("<sup>2</sup>");
    expect(html).toContain("<mark>hi</mark>");
    expect(html).toContain("<u>under</u>");
    expect(html).toContain("<summary>More <code>info</code></summary>");
    expect(html).toContain("Inside <strong>markdown</strong> with <code>code</code>.");
    expect(html).toContain(
      "<details><summary>Compact</summary><p>Compact <strong>bold</strong> and <code>code</code> and &lt;script&gt;x&lt;/script&gt;</p></details>"
    );

    // Compact <details> starting with 4-space indented code preserves the code block (LF & CRLF)
    for (const src of [
      "<details>\n<summary>Code</summary>\n    indented_in_details()\n</details>",
      "<details>\r\n<summary>Code</summary>\r\n    indented_in_details()\r\n</details>",
    ]) {
      const detailsCodeHtml = renderMd(src);
      expect(detailsCodeHtml).toContain("<details><summary>Code</summary>");
      expect(detailsCodeHtml).toContain('class="marisa-md-codeblock"');
      const detailsPre = /<pre[\s\S]*?<\/pre>/.exec(detailsCodeHtml)?.[0] ?? "";
      expect(stripTags(detailsPre).trim()).toBe("indented_in_details()");
    }
  });

  it("namespaces footnote IDs, hrefs, and aria-describedby uniquely across multiple messages", () => {
    const twoMessages = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(LightweightMarkdown, {
          content: "First message[^1]\n\n[^1]: First note",
        }),
        React.createElement(LightweightMarkdown, {
          content: "Second message[^1]\n\n[^1]: Second note",
        })
      )
    );

    const fnDefIds = [...twoMessages.matchAll(/<li id="([^"]+)"/g)].map(
      (m) => m[1]
    );
    const fnRefIds = [...twoMessages.matchAll(/id="([^"]*fnref[^"]*)"/g)].map(
      (m) => m[1]
    );
    const labelIds = [
      ...twoMessages.matchAll(/id="([^"]*footnote-label)"/g),
    ].map((m) => m[1]);
    const describedBy = [
      ...twoMessages.matchAll(/aria-describedby="([^"]+)"/g),
    ].map((m) => m[1]);
    const forwardHrefs = [
      ...twoMessages.matchAll(/href="#([^"]*fn-1)"/g),
    ].map((m) => m[1]);
    const backHrefs = [
      ...twoMessages.matchAll(/href="#([^"]*fnref-1)"/g),
    ].map((m) => m[1]);

    expect(fnDefIds).toHaveLength(2);
    expect(new Set(fnDefIds).size).toBe(2);
    expect(fnRefIds).toHaveLength(2);
    expect(new Set(fnRefIds).size).toBe(2);
    expect(labelIds).toHaveLength(2);
    expect(new Set(labelIds).size).toBe(2);
    expect(describedBy).toEqual(labelIds);
    expect(forwardHrefs).toEqual(fnDefIds);
    expect(backHrefs).toEqual(fnRefIds);
  });

  it("renders fenced code blocks with syntax highlighting, copy button, unlanguaged blocks, and unclosed streaming fences", () => {
    const tsHtml = renderMd("```ts\nconst answer: number = 42;\n```");
    expect(tsHtml).toContain('class="marisa-md-codeblock"');
    expect(tsHtml).toContain(
      'class="font-mono-code marisa-md-codeblock-lang">ts</span>'
    );
    expect(tsHtml).toContain('aria-label="复制代码"');
    expect(tsHtml).toContain("hljs-keyword");
    expect(tsHtml).toContain("hljs-number");

    const diffHtml = renderMd("```diff\n+added\n-removed\n@@ -1,1 +1,1 @@\n```");
    expect(diffHtml).toContain("hljs-addition");
    expect(diffHtml).toContain("hljs-deletion");
    expect(diffHtml).toContain("hljs-meta");

    const plainHtml = renderMd("```\nplain block\n```");
    expect(plainHtml).toContain('class="marisa-md-codeblock"');
    expect(plainHtml).toContain("plain block");

    const unknownHtml = renderMd("```nonexistentlang\nhello()\n```");
    expect(unknownHtml).toContain('class="marisa-md-codeblock"');
    expect(unknownHtml).toContain("hello()");

    const streamingHtml = renderMd("```rust\nfn main() { let x = 1;");
    expect(streamingHtml).toContain('class="marisa-md-codeblock"');
    expect(streamingHtml).toContain("hljs-keyword");
  });

  it("preserves exact code and container boundaries across list-marker fences, indented code, multiline code spans, and unclosed quoted fences", () => {
    // 1. Fence opened directly on a list marker
    const listFenceHtml = renderMd("- ```bash\n  echo $x^2$\n  ```");
    expect(listFenceHtml).toContain("<ul>");
    expect(listFenceHtml).toContain("<li>");
    expect(listFenceHtml).not.toContain("katex");
    const listPre = /<pre[\s\S]*?<\/pre>/.exec(listFenceHtml)?.[0] ?? "";
    expect(stripTags(listPre).trim()).toBe("echo $x^2$");

    // 2. 4-space indented code block
    const indentedHtml = renderMd("    echo $x^2$\n    echo \\(a+b\\)");
    expect(indentedHtml).not.toContain("katex");
    const indentedPre = /<pre[\s\S]*?<\/pre>/.exec(indentedHtml)?.[0] ?? "";
    expect(stripTags(indentedPre).trim()).toBe("echo $x^2$\necho \\(a+b\\)");

    // 3. Multiline inline code span
    const multiCodeHtml = renderMd("Span `line1\n$x^2$\nline3` end");
    expect(multiCodeHtml).not.toContain("katex");
    expect(multiCodeHtml).toContain("<code>line1 $x^2$ line3</code>");

    // 4. Display math inside a list item preserves list structure
    const listMathHtml = renderMd(
      ["- item 1", "", "  $$E = mc^2$$", "", "- item 2"].join("\n")
    );
    expect(listMathHtml).toContain("<ul>");
    expect(listMathHtml).toContain("katex-display");
    expect(listMathHtml).toMatch(/<li>[\s\S]*item 1[\s\S]*katex-display[\s\S]*<\/li>/);
    expect(listMathHtml).toContain("<li>");
    expect(listMathHtml).toContain("item 2");

    // 5. Unclosed quoted fence closes at blockquote boundary and does not suppress math after quote
    const quotedFenceHtml = renderMd(
      "> ```bash\n> echo $x^2$\n\nAfter quote $x^2$"
    );
    const quotePart = /<blockquote>[\s\S]*?<\/blockquote>/.exec(quotedFenceHtml)?.[0] ?? "";
    const afterQuote = quotedFenceHtml.slice(quotedFenceHtml.indexOf("</blockquote>"));
    expect(quotePart).not.toContain("katex");
    expect(stripTags(quotePart)).toContain("echo $x^2$");
    expect(afterQuote).toContain("katex");
  });

  it("never mutates link destinations, reference definitions, angle-bracket URLs, or autolinks containing $", () => {
    const md = [
      "Autolink: https://example.com/$a$/$b$",
      "",
      "Angle autolink: <https://example.com/$a$/$b$>",
      "",
      "Inline: [inline](https://example.com/$a$/$b$)",
      "",
      "Angle dest: [angle](<https://example.com/a(b)/$a$/$b$>)",
      "",
      "Multiline: [multi](\nhttps://example.com/$a$/$b$\n)",
      "",
      "Ref: [ref][r1]",
      "",
      "[r1]: https://example.com/$a$/$b$",
    ].join("\n");

    const html = renderMd(md);
    expect(html).not.toContain("katex");
    expect(html).not.toContain("$$a$$");
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      "https://example.com/$a$/$b$",
      "https://example.com/$a$/$b$",
      "https://example.com/$a$/$b$",
      "https://example.com/a(b)/$a$/$b$",
      "https://example.com/$a$/$b$",
      "https://example.com/$a$/$b$",
    ]);
  });

  it("preserves generic angle brackets, blocks raw HTML XSS, and enforces CSP-compatible image policy", () => {
    const md = [
      "Types: Promise<string>, Vec<T>, Record<string, unknown>, <file_path>",
      "",
      "<script>alert(1)</script>",
      '<img src="x" onerror="alert(1)" />',
      '<details onclick="alert(1)"><summary>evil</summary>body</details>',
      "",
      "[bad js](javascript:alert(1))",
      "[bad data](data:text/html,<script>alert(1)</script>)",
      "[bad file](file:///etc/passwd)",
      "[bad mail](mailto:/hello@example.com)",
      "[relative](./README.md)",
      "[good](https://github.com/yqwu905/marisa)",
      "[mail](mailto:hi@example.com)",
      "![svg](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)",
      "![asset](asset://localhost/pic.png)",
      "![png](data:image/png;base64,iVBORw0KGgo=)",
      "![Screenshot](https://example.com/pic.png)",
    ].join("\n");

    const html = renderMd(md);
    // Generic types preserved literally
    expect(html).toContain("Promise&lt;string&gt;");
    expect(html).toContain("Vec&lt;T&gt;");
    expect(html).toContain("Record&lt;string, unknown&gt;");
    expect(html).toContain("&lt;file_path&gt;");

    // No executable HTML tags or event-handler attributes
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/<img[^>]*onerror=/i);
    expect(html).not.toMatch(/<details[^>]*onclick=/i);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("file:///etc/passwd");
    expect(html).not.toContain('href="./README.md"');
    expect(html).not.toContain('href="mailto:/hello@example.com"');

    // Allowed links render properly
    expect(html).toContain('href="https://github.com/yqwu905/marisa"');
    expect(html).toContain('href="mailto:hi@example.com"');

    // Image policy: only safe base64 raster data URI emits <img>; remote http(s) renders as clickable link; svg & asset blocked
    expect(html).not.toContain("data:image/svg+xml");
    expect(html).not.toContain('src="asset://');
    expect(html).toContain('<img src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).not.toContain('<img src="https://example.com/pic.png"');
    expect(html).toContain(
      'href="https://example.com/pic.png" target="_blank" rel="noopener noreferrer" title="https://example.com/pic.png" class="marisa-md-external-img"'
    );

    // Linked remote image (e.g. badge) must NOT produce nested <a> elements
    const badgeHtml = renderMd(
      "[![Build](https://example.com/badge.png)](https://example.com/build)"
    );
    const anchorMatches = badgeHtml.match(/<a\b/g) ?? [];
    expect(anchorMatches.length).toBe(1);
    expect(badgeHtml).toContain('href="https://example.com/build"');
    expect(badgeHtml).toContain('<span title="https://example.com/badge.png" class="marisa-md-external-img">');
  });

  it("does not swallow links or code spans with inline math, supports emphasized math, and does not swallow blocks on unclosed \\[", () => {
    // 1. [$5](...) and currency followed by balanced links / autolinks must keep links intact
    const currencyLinkHtml = renderMd(
      "[$5](https://example.com/?currency=$)"
    );
    expect(currencyLinkHtml).not.toContain("katex");
    expect(currencyLinkHtml).toContain(
      '<a href="https://example.com/?currency=$"'
    );
    expect(currencyLinkHtml).toContain(">$5</a>");

    for (const [linkCase, expectedHref] of [
      [
        "Pay $5 and see [pricing](https://example.com/?currency=$).",
        "https://example.com/?currency=$",
      ],
      [
        "Pay $5 and see <https://example.com/?currency=$>.",
        "https://example.com/?currency=$",
      ],
      [
        "Pay $5 and see https://example.com/?currency=$ now.",
        "https://example.com/?currency=$",
      ],
      [
        "Pay $5 and see www.example.com/?currency=$ now.",
        "http://www.example.com/?currency=$",
      ],
      [
        "Pay $5 and see\twww.example.com/?currency=$ now.",
        "http://www.example.com/?currency=$",
      ],
      [
        "Pay $5 and see [pricing]( #currency=$).",
        "#currency=$",
      ],
      [
        "Pay $5 and email <mailto:billing@example.com?subject=$>.",
        "mailto:billing@example.com?subject=$",
      ],
    ] as const) {
      const html = renderMd(linkCase);
      expect(html, linkCase).not.toContain("katex");
      expect(html, linkCase).toContain(`<a href="${expectedHref}"`);
    }

    // Valid LaTeX with brackets followed by parentheses and backslash-leading commands render as KaTeX
    for (const validMath of [
      "$\\left[a,b\\right](x+y)$",
      "$\\left[a,b\\right](x:y)$",
      "\\(\\left[a,b\\right](x+y)\\)",
      "\\(\\frac{1}{2}\\)",
      "$\\text{mailto: contact}$",
      "$[a,b](1/2)$",
    ]) {
      const html = renderMd(validMath);
      expect(html, validMath).toContain("katex");
    }
    expect(renderMd("Empty \\(\\) stays literal")).not.toContain("katex");

    // 2. Unclosed \( must NOT consume a \) inside an inline code span
    const parenCodeHtml = renderMd("Start \\( text `code \\)` end");
    expect(parenCodeHtml).not.toContain("katex");
    expect(parenCodeHtml).toContain("<code>code \\)</code>");

    // 3. Bold / italic / strikethrough inline math must render both emphasis and KaTeX
    const emphMathHtml = renderMd("**$x$** and *$y$* and _$z$_ and ~~$w$~~");
    expect(emphMathHtml).toMatch(/<strong><span class="katex">[\s\S]*?<\/span><\/strong>/);
    expect(emphMathHtml).toMatch(/<em><span class="katex">[\s\S]*?<\/span><\/em>/);
    expect(emphMathHtml).toMatch(/<del><span class="katex">[\s\S]*?<\/span><\/del>/);

    // 4. Unclosed standalone \[ must NOT swallow subsequent headings or tables
    const unclosedBracketHtml = renderMd(
      [
        "\\[",
        "",
        "## Real Heading",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
      ].join("\n")
    );
    expect(unclosedBracketHtml).not.toContain("katex");
    expect(unclosedBracketHtml).toContain("<h2>Real Heading</h2>");
    expect(unclosedBracketHtml).toContain("<table>");
  });

  it("renders inline and display LaTeX math while protecting currency and shell variables including $USER:$?", () => {
    const md = [
      "Inline: $x^2 + y^2 = z^2$, \\(a + b = c\\), 设 $k = 1$，and Is $x$?",
      "",
      "$$E = mc^2$$",
      "",
      "\\[",
      "\\frac{1}{2} \\tag{1}",
      "\\]",
      "",
      "\\[a^2 + b^2 = c^2\\]",
      "",
      "Costs $0.05 and $0.12, range $5-$10, and formula $y = 2x$.",
      "",
      "Env: $HOME and $PATH, $FOO/$BAR, $USER:$?, $DIR/$?, $(a)/$(b), ${X}/${Y}.",
      "",
      "Code span `$x^2$` and `\\(a\\)` and ``a `b` c``.",
    ].join("\n");

    const html = renderMd(md, "text-[12.5px]");
    expect(html).toContain('class="marisa-markdown text-[12.5px]"');
    expect(html).toContain("katex");
    const displayMatches = html.match(/katex-display/g) ?? [];
    expect(displayMatches.length).toBe(3);

    // Currency & shell variables stay intact as plain text
    expect(html).toContain("Costs $0.05 and $0.12, range $5-$10, and formula ");
    expect(html).toContain(
      "Env: $HOME and $PATH, $FOO/$BAR, $USER:$?, $DIR/$?, $(a)/$(b), ${X}/${Y}."
    );
    // Prose question mark after inline math still works
    expect(html).toMatch(/and Is <span class="katex">[\s\S]*?<\/span>\?/);
    // Code spans untouched
    expect(html).toContain("<code>$x^2$</code>");
    expect(html).toContain("<code>\\(a\\)</code>");
    expect(html).toContain("<code>a `b` c</code>");
  });

  it("keeps bundled KaTeX CSS class names aligned with rehype-katex HTML output", () => {
    const html = renderMd("$$\n\\frac{a}{b} \\tag{1}\n$$");
    const katexCss = fs.readFileSync(
      path.resolve(process.cwd(), "node_modules/katex/dist/katex.min.css"),
      "utf8"
    );
    expect(html).toContain('class="base"');
    expect(html).toContain('class="strut"');
    expect(katexCss).toContain(".katex .base");
    expect(katexCss).toContain(".katex .strut");
    expect(katexCss).toContain(".katex-display");
  });

  it("handles malformed or streaming partial LaTeX without throwing", () => {
    expect(() => renderMd("Streaming $$\\frac{a")).not.toThrow();
    expect(() => renderMd("Streaming \\[\n\\frac{a")).not.toThrow();
    expect(() => renderMd("Bad $$\\undefinedcmd{$$")).not.toThrow();
  });

  it("keeps DiffViewer rendering additions, deletions, and hunks", () => {
    const html = renderToStaticMarkup(
      React.createElement(DiffViewer, {
        diff: "@@ -1,2 +1,2 @@\n-old\n+new\n context",
      })
    );
    expect(html).toContain("diff-line-hunk");
    expect(html).toContain("diff-line-del");
    expect(html).toContain("diff-line-add");
  });
});

describe("markdownPipeline URL & image validation", () => {
  it("sanitizes link hrefs consistently with Rust browser::validate_external_url", () => {
    expect(sanitizeLinkHref("https://example.com/a")).toEqual({
      href: "https://example.com/a",
      kind: "external",
    });
    expect(sanitizeLinkHref("mailto:user@example.com")).toEqual({
      href: "mailto:user@example.com",
      kind: "external",
    });
    expect(
      sanitizeLinkHref("mailto:hello@example.com?subject=Hello%20world")
    ).toEqual({
      href: "mailto:hello@example.com?subject=Hello%20world",
      kind: "external",
    });
    expect(sanitizeLinkHref("#user-content-fn-1")).toEqual({
      href: "#user-content-fn-1",
      kind: "hash",
    });

    for (const bad of [
      "",
      "javascript:alert(1)",
      "mailto:",
      "mailto:?subject=Hello",
      "mailto:/hello@example.com",
      "mailto://example.com/user",
      "mailto:hello world@example.com",
      "mailto:hello%20world@example.com",
      "mailto:hello%0d%0a@example.com",
      "mailto:hello%00@example.com",
      "mailto:hello%C2%A0world@example.com",
      "mailto:hello@example.com?subject=Hello world",
      "file:///etc/passwd",
      "./local.md",
      "https://example.com\nfoo",
    ]) {
      expect(sanitizeLinkHref(bad), bad).toBeNull();
    }
  });

  it("applies CSP-compatible image sanitization", () => {
    expect(sanitizeImageSrc("data:image/png;base64,iVBORw0KGgo=")).toEqual({
      kind: "inline",
      src: "data:image/png;base64,iVBORw0KGgo=",
    });
    expect(sanitizeImageSrc("https://example.com/a.png")).toEqual({
      kind: "external",
      href: "https://example.com/a.png",
    });
    expect(sanitizeImageSrc("asset://localhost/img.png")).toBeNull();
    expect(sanitizeImageSrc("data:image/svg+xml;base64,AAAA")).toBeNull();
    expect(sanitizeImageSrc("javascript:alert(1)")).toBeNull();
  });

  it("validates open_external_url in browser preview mock using the same rules", async () => {
    await expect(
      invokeCmd("open_external_url", { url: "https://example.com/docs" })
    ).resolves.toBe(true);
    await expect(
      invokeCmd("open_external_url", { url: "mailto:hello@example.com" })
    ).resolves.toBe(true);
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "mailto:/hello@example.com",
      "mailto://host/user",
      "mailto:bad%0d%0a@example.com",
      "#anchor",
    ]) {
      await expect(
        invokeCmd("open_external_url", { url: bad }),
        bad
      ).rejects.toThrow();
    }
  });
});
