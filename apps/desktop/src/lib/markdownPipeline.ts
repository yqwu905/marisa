import LinkifyIt from "linkify-it";

export interface SanitizedLink {
  href: string;
  kind: "external" | "hash";
}

export type SanitizedImage =
  | { kind: "inline"; src: string }
  | { kind: "external"; href: string };

const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const UNICODE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * Validates Markdown link targets.
 * Allows http:, https:, mailto:, and in-page #hash anchors.
 * Matches Rust `browser::validate_external_url` rules for external links.
 */
export function sanitizeLinkHref(rawHref?: string | null): SanitizedLink | null {
  if (!rawHref) return null;
  if (ASCII_CONTROL_RE.test(rawHref)) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("#")) {
    return trimmed.length > 1 ? { href: trimmed, kind: "hash" } : null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname) return null;
    if (ASCII_CONTROL_RE.test(parsed.href) || /\s/.test(parsed.href)) {
      return null;
    }
    return { href: parsed.href, kind: "external" };
  }

  if (parsed.protocol === "mailto:") {
    // Reject hierarchical mailto URLs such as `mailto:/user` or `mailto://host/user`
    // to match Rust `Url::cannot_be_a_base()`.
    if (/^mailto:\//i.test(trimmed)) return null;
    if (!parsed.pathname.trim() || /\s/.test(trimmed)) return null;
    try {
      const decoded = decodeURIComponent(parsed.pathname);
      if (UNICODE_CONTROL_RE.test(decoded) || /\s/.test(decoded)) return null;
    } catch {
      return null;
    }
    if (ASCII_CONTROL_RE.test(parsed.href) || /\s/.test(parsed.href)) {
      return null;
    }
    return { href: parsed.href, kind: "external" };
  }

  return null;
}

/**
 * Explicit CSP-compatible image policy for Tauri (`img-src 'self' asset: data:` without broad scope):
 * - Safe base64 raster data URIs render inline as `<img>` (SVG excluded).
 * - External `http:` / `https:` images are never fetched automatically; they render as
 *   clickable external links opened via `open_external_url` on user click.
 * - All other schemes (`asset:`, `file:`, `javascript:`, `data:image/svg+xml`, relative paths)
 *   are rejected and fall back to alt text only.
 */
export function sanitizeImageSrc(rawSrc?: string | null): SanitizedImage | null {
  if (!rawSrc) return null;
  if (ASCII_CONTROL_RE.test(rawSrc)) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;

  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return { kind: "inline", src: trimmed };
  }

  const external = sanitizeLinkHref(trimmed);
  if (
    external &&
    external.kind === "external" &&
    (external.href.startsWith("http://") || external.href.startsWith("https://"))
  ) {
    return { kind: "external", href: external.href };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Tokenizer-level Safe Math Plugin (micromark + mdast)
// ---------------------------------------------------------------------------
// Runs inside remark-parse / micromark so code fences (including fences opened
// on list markers), 4-space indented code, multiline code spans, link
// destinations, reference definitions, autolinks, and blockquote/list
// boundaries are preserved 100% natively by CommonMark.

type Code = number | null;
type State = (code: Code) => State | undefined;

interface MicromarkToken {
  type: string;
}

interface MicromarkEffects {
  enter(type: string): MicromarkToken;
  exit(type: string): MicromarkToken;
  consume(code: number): void;
  attempt(
    construct: MicromarkConstruct,
    ok: State,
    nok?: State
  ): State;
  check(
    construct: MicromarkConstruct,
    ok: State,
    nok?: State
  ): State;
}

interface MicromarkContext {
  events: Array<[string, MicromarkToken, { sliceSerialize(t: MicromarkToken, expandTabs?: boolean): string }]>;
  interrupt?: boolean;
  now(): { line: number; column: number; offset: number };
  parser: {
    lazy: Record<number, boolean>;
    constructs: { disable: { null?: string[] } };
  };
}

interface MicromarkConstruct {
  name?: string;
  concrete?: boolean;
  partial?: boolean;
  previous?(code: Code): boolean;
  tokenize(
    this: MicromarkContext,
    effects: MicromarkEffects,
    ok: State,
    nok: State
  ): State;
}

interface MdastNode {
  url?: string;
  position?: { start: { offset?: number } };
  type: string;
  value?: string;
  meta?: string | null;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
    hChildren?: HastNode[];
    marisaInlineOnly?: boolean;
  };
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function isLineEnding(code: Code): boolean {
  return code === -5 || code === -4 || code === -3;
}

function isInlineSpace(code: Code): boolean {
  return code === 32 || code === 9 || code === -2 || code === -1;
}

function isAsciiDigit(code: Code): boolean {
  return code !== null && code >= 48 && code <= 57;
}

function isAsciiLetter(code: Code): boolean {
  return (
    code !== null &&
    ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))
  );
}

function isAsciiAlnum(code: Code): boolean {
  return isAsciiDigit(code) || isAsciiLetter(code);
}

// Disallowed immediately after a closing `$` of single-dollar inline math.
// Protects currency (`$5-$10`, `$10,$20`), env vars (`$HOME:$PATH`, `$FOO/$BAR`),
// shell substitutions (`$(a)/$(b)`, `${A}/${B}`), and double-dollar adjacency (`$a$$b$`).
function isAlwaysDisallowedAfterClosingDollar(code: Code): boolean {
  return (
    isAsciiAlnum(code) ||
    code === 36 || // $
    code === 40 || // (
    code === 123 // {
  );
}

// Characters that can start shell special variables (`$?`, `$!`, `$#`, `$@`, `$*`, `$_`)
// OR valid prose/Markdown punctuation (`Is $x$?`, `**$x$**`, `*$x$*`, `_$x$_`).
// Rejected when preceded by a shell separator (`$USER:$?`, `$A:$*`, `$DIR/$_`),
// allowed when closing a normal inline math expression.
function isContextSensitiveAfterClosingDollar(code: Code): boolean {
  return (
    code === 63 || // ?
    code === 33 || // !
    code === 35 || // #
    code === 64 || // @
    code === 42 || // *
    code === 95 // _
  );
}

// Punctuation/shell separators that never end a valid inline LaTeX expression
// when followed immediately by shell-special-var characters.
function isShellSeparatorBeforeClose(code: Code): boolean {
  return (
    code === 58 || // :
    code === 47 || // /
    code === 61 || // =
    code === 44 || // ,
    code === 59 || // ;
    code === 40 || // (
    code === 91 || // [
    code === 123 || // {
    code === 43 || // +
    code === 45 // -
  );
}

function consumeSpaces(
  effects: MicromarkEffects,
  ok: State,
  type: string,
  max?: number
): State {
  let size = 0;
  return start;

  function start(code: Code): State | undefined {
    if (isInlineSpace(code) && (max === undefined || size < max)) {
      effects.enter(type);
      return inside(code);
    }
    return ok(code);
  }

  function inside(code: Code): State | undefined {
    if (isInlineSpace(code) && (max === undefined || size < max)) {
      effects.consume(code!);
      size++;
      return inside;
    }
    effects.exit(type);
    return ok(code);
  }
}

// Detects Markdown inline links or GFM/angle autolinks inside a candidate inline
// math span so unmatched currency `$5` or `\(` never swallows links such as
// `[pricing](https://.../?currency=$)`, `[pricing]( #currency=$)`,
// `www.example.com/?currency=$`, or `<mailto:billing@example.com?subject=$>`,
// while still allowing valid LaTeX like `$\left[a,b\right](x+y)$`,
// `$\left[a,b\right](x:y)$`, `$[a,b](1/2)$`, and `$\text{mailto: contact}$`.
const MARKDOWN_LINK_OR_AUTOLINK_RE =
  /(?:https?:\/\/|mailto:[^\s<>}]+|(?:^|[\s(<])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|\]\(\s*(?:(?:https?|ftp):\/\/|mailto:|www\.|\/|\.\.?\/|#|<|[^()\s]*[?#]))/i;

const singleDollarMathConstruct: MicromarkConstruct = {
  name: "marisaSingleDollarMath",
  previous(code) {
    // Reject `\$`, `$$`, or alphanumeric immediately preceding `$` (e.g. `foo$x$`)
    return code !== 36 && code !== 92 && !isAsciiAlnum(code);
  },
  tokenize(effects, ok, nok) {
    let lastCode: Code = null;
    let raw = "";
    let bracketDepth = 0;
    return start;

    function start(code: Code): State | undefined {
      if (code !== 36) return nok(code);
      effects.enter("mathText");
      effects.enter("marisaInlineOnlySequence");
      effects.consume(code);
      return afterOpen;
    }

    function afterOpen(code: Code): State | undefined {
      // Leave `$$` to remark-math; Pandoc rule disallows whitespace right after opening `$`
      if (
        code === null ||
        code === 36 ||
        isLineEnding(code) ||
        isInlineSpace(code)
      ) {
        return nok(code);
      }
      effects.exit("marisaInlineOnlySequence");
      effects.enter("mathTextData");
      return data(code);
    }

    function pushCode(code: number): void {
      effects.consume(code);
      if (code >= 0) {
        raw += String.fromCodePoint(code);
      } else if (isInlineSpace(code)) {
        // Micromark represents tabs/virtual spaces as negative codes (-2/-1)
        raw += " ";
      }
      lastCode = code;
    }

    function data(code: Code): State | undefined {
      // Single-dollar math stays within one line and never crosses backtick code spans
      if (code === null || isLineEnding(code) || code === 96) {
        return nok(code);
      }

      if (code === 92) {
        pushCode(code);
        return escaped;
      }

      if (code === 91) {
        bracketDepth++;
        pushCode(code);
        return data;
      }

      if (code === 93) {
        if (bracketDepth > 0) {
          bracketDepth--;
          pushCode(code);
          return data;
        }
        // Unmatched `]` followed by `(` or `[` belongs to an outer Markdown link (`[$5](url)`)
        pushCode(code);
        return afterUnmatchedRightBracket;
      }

      if (code === 36) {
        // Pandoc rule: closing `$` cannot be preceded by whitespace
        if (
          raw.length === 0 ||
          isInlineSpace(lastCode) ||
          MARKDOWN_LINK_OR_AUTOLINK_RE.test(raw)
        ) {
          return nok(code);
        }
        effects.exit("mathTextData");
        effects.enter("mathTextSequence");
        effects.consume(code);
        effects.exit("mathTextSequence");
        effects.exit("mathText");
        return afterClose;
      }

      pushCode(code);
      return data;
    }

    function afterUnmatchedRightBracket(code: Code): State | undefined {
      if (code === 40 || code === 91) {
        return nok(code);
      }
      return data(code);
    }

    function escaped(code: Code): State | undefined {
      if (code === null || isLineEnding(code)) {
        return nok(code);
      }
      pushCode(code);
      return data;
    }

    function afterClose(code: Code): State | undefined {
      if (isAlwaysDisallowedAfterClosingDollar(code)) {
        return nok(code);
      }
      if (
        isContextSensitiveAfterClosingDollar(code) &&
        isShellSeparatorBeforeClose(lastCode)
      ) {
        return nok(code);
      }
      return ok(code);
    }
  },
};

const latexTextMathConstruct: MicromarkConstruct = {
  name: "marisaLatexTextMath",
  previous(code) {
    return code !== 92;
  },
  tokenize(effects, ok, nok) {
    let closeChar = 0;
    let hasNonSpace = false;
    let raw = "";
    let bracketDepth = 0;
    return start;

    function start(code: Code): State | undefined {
      if (code !== 92) return nok(code);
      effects.enter("mathText");
      effects.enter("mathTextSequence");
      effects.consume(code);
      return openSecond;
    }

    function openSecond(code: Code): State | undefined {
      if (code === 40) {
        // \( ... \) -> inline only (wrap `(` in marisaInlineOnlySequence)
        closeChar = 41;
        effects.exit("mathTextSequence");
        effects.enter("marisaInlineOnlySequence");
        effects.consume(code);
        effects.exit("marisaInlineOnlySequence");
        return between;
      }
      if (code === 91) {
        // \[ ... \] -> display candidate when sole child of paragraph
        closeChar = 93;
        effects.consume(code);
        effects.exit("mathTextSequence");
        return between;
      }
      return nok(code);
    }

    function isClosingDelimiter(
      eff: MicromarkEffects,
      ok2: State,
      nok2: State
    ): State {
      return (c: Code) => {
        if (c !== 92) return nok2(c);
        eff.enter("mathTextSequence");
        eff.consume(c);
        return (c2: Code) => {
          if (c2 === closeChar) {
            eff.consume(c2);
            eff.exit("mathTextSequence");
            return ok2;
          }
          return nok2(c2);
        };
      };
    }

    function pushCode(code: number): void {
      effects.consume(code);
      if (code >= 0) {
        raw += String.fromCodePoint(code);
      } else if (isInlineSpace(code)) {
        raw += " ";
      }
      if (!isInlineSpace(code)) {
        hasNonSpace = true;
      }
    }

    function between(code: Code): State | undefined {
      if (code === null || isLineEnding(code) || code === 96) {
        return nok(code);
      }
      if (code === 92) {
        return effects.check(
          { partial: true, tokenize: isClosingDelimiter },
          closingStart,
          dataStart
        )(code);
      }
      return dataStart(code);
    }

    function dataStart(code: Code): State | undefined {
      effects.enter("mathTextData");
      return data(code);
    }

    function data(code: Code): State | undefined {
      // Never cross line endings or backtick code spans
      if (code === null || isLineEnding(code) || code === 96) {
        return nok(code);
      }
      if (code === 92) {
        return effects.check(
          { partial: true, tokenize: isClosingDelimiter },
          exitDataAndClose,
          consumeBackslashPair
        )(code);
      }
      if (code === 91) {
        bracketDepth++;
        pushCode(code);
        return data;
      }
      if (code === 93) {
        if (bracketDepth > 0) {
          bracketDepth--;
          pushCode(code);
          return data;
        }
        pushCode(code);
        return afterUnmatchedRightBracket;
      }
      pushCode(code);
      return data;
    }

    function afterUnmatchedRightBracket(code: Code): State | undefined {
      if (code === 40 || code === 91) {
        return nok(code);
      }
      return data(code);
    }

    function consumeBackslashPair(code: Code): State | undefined {
      pushCode(code!);
      return (next: Code) => {
        if (next === null || isLineEnding(next) || next === 96) {
          return nok(next);
        }
        pushCode(next);
        return data;
      };
    }

    function exitDataAndClose(code: Code): State | undefined {
      effects.exit("mathTextData");
      return closingStart(code);
    }

    function closingStart(code: Code): State | undefined {
      if (!hasNonSpace || MARKDOWN_LINK_OR_AUTOLINK_RE.test(raw)) {
        return nok(code);
      }
      effects.enter("mathTextSequence");
      effects.consume(code!);
      return (c2: Code) => {
        effects.consume(c2!);
        effects.exit("mathTextSequence");
        effects.exit("mathText");
        return ok;
      };
    }
  },
};

const nonLazyContinuationConstruct: MicromarkConstruct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const self = this;
    return start;

    function start(code: Code): State | undefined {
      if (code === null) return ok(code);
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return lineStart;
    }

    function lineStart(code: Code): State | undefined {
      return self.parser.lazy[self.now().line] ? nok(code) : ok(code);
    }
  },
};

const latexFlowMathConstruct: MicromarkConstruct = {
  name: "marisaLatexFlowMath",
  concrete: true,
  tokenize(effects, ok, nok) {
    const self = this;
    const tail = self.events[self.events.length - 1];
    const initialSize =
      tail && tail[1].type === "linePrefix"
        ? tail[2].sliceSerialize(tail[1], true).length
        : 0;
    return start;

    function start(code: Code): State | undefined {
      if (code !== 92) return nok(code);
      effects.enter("mathFlow");
      effects.enter("mathFlowFence");
      effects.enter("mathFlowFenceSequence");
      effects.consume(code);
      return openBracket;
    }

    function openBracket(code: Code): State | undefined {
      if (code !== 91) return nok(code);
      effects.consume(code);
      effects.exit("mathFlowFenceSequence");
      return consumeSpaces(effects, afterOpenFence, "whitespace");
    }

    function afterOpenFence(code: Code): State | undefined {
      // Require an actual newline after `\[` so standalone single-line `\[E=mc^2\]`
      // is handled cleanly by text math, and bare `\[` at EOF isn't an empty math block.
      if (!isLineEnding(code)) {
        return nok(code);
      }
      effects.exit("mathFlowFence");
      if (self.interrupt) {
        return ok(code);
      }
      return effects.attempt(
        nonLazyContinuationConstruct,
        beforeNonLazyContinuation,
        nok
      )(code);
    }

    function beforeNonLazyContinuation(code: Code): State | undefined {
      return effects.attempt(
        { partial: true, tokenize: tokenizeClosingBracket },
        after,
        contentStart
      )(code);
    }

    function contentStart(code: Code): State | undefined {
      return initialSize
        ? consumeSpaces(effects, beforeContentChunk, "linePrefix", initialSize)(
            code
          )
        : beforeContentChunk(code);
    }

    function beforeContentChunk(code: Code): State | undefined {
      // Unclosed `\[` must NOT swallow subsequent headings/tables/blocks into math
      if (code === null) return nok(code);
      if (isLineEnding(code)) {
        return effects.attempt(
          nonLazyContinuationConstruct,
          beforeNonLazyContinuation,
          nok
        )(code);
      }
      effects.enter("mathFlowValue");
      return contentChunk(code);
    }

    function contentChunk(code: Code): State | undefined {
      if (code === null) {
        effects.exit("mathFlowValue");
        return nok(code);
      }
      if (isLineEnding(code)) {
        effects.exit("mathFlowValue");
        return beforeContentChunk(code);
      }
      effects.consume(code);
      return contentChunk;
    }

    function after(code: Code): State | undefined {
      effects.exit("mathFlow");
      return ok(code);
    }

    function tokenizeClosingBracket(
      eff: MicromarkEffects,
      ok2: State,
      nok2: State
    ): State {
      const disableIndented =
        self.parser.constructs.disable.null?.includes("codeIndented") ?? false;
      return consumeSpaces(
        eff,
        beforeCloseSeq,
        "linePrefix",
        disableIndented ? undefined : 3
      );

      function beforeCloseSeq(code: Code): State | undefined {
        if (code !== 92) return nok2(code);
        eff.enter("mathFlowFence");
        eff.enter("mathFlowFenceSequence");
        eff.consume(code);
        return closeBracket;
      }

      function closeBracket(code: Code): State | undefined {
        if (code !== 93) return nok2(code);
        eff.consume(code);
        eff.exit("mathFlowFenceSequence");
        return consumeSpaces(eff, afterCloseSeq, "whitespace");
      }

      function afterCloseSeq(code: Code): State | undefined {
        if (code === null || isLineEnding(code)) {
          eff.exit("mathFlowFence");
          return ok2(code);
        }
        return nok2(code);
      }
    }
  },
};

function promoteStandaloneDisplayMath(nodes: MdastNode[]): MdastNode[] {
  return nodes.map((node) => {
    if (
      node.type === "paragraph" &&
      Array.isArray(node.children) &&
      node.children.length === 1 &&
      node.children[0].type === "inlineMath" &&
      !node.children[0].data?.marisaInlineOnly
    ) {
      const value = (node.children[0].value ?? "").trim();
      return {
        type: "math",
        meta: null,
        value,
        data: {
          hName: "pre",
          hChildren: [
            {
              type: "element",
              tagName: "code",
              properties: {
                className: ["language-math", "math-display"],
              },
              children: [{ type: "text", value }],
            },
          ],
        },
      };
    }

    if (node.type === "inlineMath" && node.data?.marisaInlineOnly) {
      const trimmed = (node.value ?? "").trim();
      const { marisaInlineOnly: _drop, ...restData } = node.data;
      return {
        ...node,
        value: trimmed,
        data: {
          ...restData,
          hChildren: [{ type: "text", value: trimmed }],
        },
      };
    }

    if (node.type === "inlineMath" && typeof node.value === "string") {
      const trimmed = node.value.trim();
      if (trimmed !== node.value && node.data) {
        return {
          ...node,
          value: trimmed,
          data: {
            ...node.data,
            hChildren: [{ type: "text", value: trimmed }],
          },
        };
      }
    }

    if (Array.isArray(node.children) && node.children.length > 0) {
      return {
        ...node,
        children: promoteStandaloneDisplayMath(node.children),
      };
    }
    return node;
  });
}

export function remarkSafeMath(this: { data(): object }) {
  const data = this.data() as {
    micromarkExtensions?: unknown[];
    fromMarkdownExtensions?: unknown[];
  };
  const micromarkExtensions =
    data.micromarkExtensions ?? (data.micromarkExtensions = []);
  const fromMarkdownExtensions =
    data.fromMarkdownExtensions ?? (data.fromMarkdownExtensions = []);

  micromarkExtensions.push({
    flow: {
      92: latexFlowMathConstruct,
    },
    text: {
      36: singleDollarMathConstruct,
      92: latexTextMathConstruct,
    },
  });

  fromMarkdownExtensions.push({
    enter: {
      marisaInlineOnlySequence(this: { stack: MdastNode[] }) {
        const current = this.stack[this.stack.length - 1];
        if (current) {
          current.data = { ...(current.data ?? {}), marisaInlineOnly: true };
        }
      },
    },
  });

  return (tree: MdastNode) => {
    if (Array.isArray(tree.children)) {
      tree.children = promoteStandaloneDisplayMath(tree.children);
    }
  };
}

// ---------------------------------------------------------------------------
// Safe HTML mdast Plugin
// ---------------------------------------------------------------------------
// Converts a narrow allowlist of benign, attribute-free HTML nodes (<br>,
// block-level <hr>, <kbd>, <sub>, <sup>, <mark>, <u>, <s>, <del>, <ins>, and
// block-level <details>/<summary>) into structured mdast nodes, parsing
// Markdown inside supported <details> bodies via the active remark processor
// while leaving unknown tags (Promise<string>, Vec<T>, <script>, etc.) as
// harmless escaped literal text.

const BLOCK_PARENT_TYPES = new Set([
  "root",
  "blockquote",
  "listItem",
  "footnoteDefinition",
  "marisaDetails",
]);
const MAX_SAFE_HTML_PARSE_DEPTH = 4;

const BR_TAG_RE = /^<br\s*\/?>$/i;
const HR_TAG_RE = /^<hr\s*\/?>$/i;
const HR_LEADING_BLOCK_RE = /^<hr\s*\/?>[ \t]*\n([\s\S]+)$/i;
const SAFE_INLINE_OPEN_RE = /^<(kbd|sub|sup|mark|u|s|del|ins)>$/i;
const DETAILS_OPEN_RE =
  /^<details(\s+open)?\s*>[ \t]*(?:\n?[ \t]*<summary>([\s\S]*?)<\/summary>[ \t]*)?(?:\n([\s\S]*))?$/i;
const DETAILS_CLOSE_RE = /^<\/details>\s*$/i;
const SUMMARY_ONLY_RE = /^<summary>([\s\S]*?)<\/summary>[ \t]*(?:\n([\s\S]*))?$/i;
const DETAILS_START_RE = /^<details(\s+open)?\s*>/i;
const DETAILS_END_RE = /<\/details>\s*$/i;
const DETAILS_LEADING_SUMMARY_RE = /^(?:[ \t]*\n)*[ \t]*<summary>([\s\S]*?)<\/summary>/i;

type ParseFn = (markdown: string) => MdastNode;

function stripOuterBlankLines(markdown: string): string {
  // Normalize CRLF/CR line endings and strip only leading/trailing blank lines,
  // preserving leading horizontal indentation (e.g. 4-space indented code blocks).
  return markdown
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

function parseCompactDetails(
  raw: string
): { open: boolean; summary?: string; body: string } | null {
  const startMatch = DETAILS_START_RE.exec(raw);
  const endMatch = DETAILS_END_RE.exec(raw);
  if (!startMatch || !endMatch) return null;
  if (startMatch[0].length > endMatch.index) return null;

  let inner = raw.slice(startMatch[0].length, endMatch.index);
  if (/<\/?details\b/i.test(inner)) return null;

  let summary: string | undefined;
  const sumMatch = DETAILS_LEADING_SUMMARY_RE.exec(inner);
  if (sumMatch) {
    summary = sumMatch[1];
    inner = inner.slice(sumMatch[0].length);
  }
  // Drop only a single trailing newline right after `<details>` or `</summary>`,
  // keeping any indentation on the first body line intact.
  const body = inner.replace(/^[ \t]*\n/, "");
  return { open: Boolean(startMatch[1]), summary, body };
}

function parseSnippet(
  parse: ParseFn | undefined,
  markdown: string,
  depth: number
): MdastNode[] {
  const cleaned = stripOuterBlankLines(markdown);
  if (!/\S/.test(cleaned)) return [];
  if (!parse || depth >= MAX_SAFE_HTML_PARSE_DEPTH) {
    return [{ type: "paragraph", children: [{ type: "text", value: cleaned }] }];
  }
  const root = parse(cleaned);
  const children = Array.isArray(root.children) ? root.children : [];
  return promoteStandaloneDisplayMath(
    transformChildren(children, "root", parse, depth + 1)
  );
}

function makeSummaryNode(
  summaryText: string,
  parse: ParseFn | undefined,
  depth: number
): MdastNode {
  const parsed = parseSnippet(parse, summaryText, depth);
  const summaryChildren =
    parsed.length === 1 &&
    parsed[0].type === "paragraph" &&
    Array.isArray(parsed[0].children)
      ? parsed[0].children
      : [{ type: "text", value: summaryText.trim() }];
  return {
    type: "marisaSummary",
    data: { hName: "summary" },
    children: summaryChildren,
  };
}

function makeDetailsNode(
  open: boolean,
  summaryText: string | undefined,
  bodyChildren: MdastNode[],
  parse: ParseFn | undefined,
  depth: number
): MdastNode {
  const children: MdastNode[] = [];
  if (summaryText !== undefined) {
    children.push(makeSummaryNode(summaryText, parse, depth));
  }
  children.push(...bodyChildren);
  return {
    type: "marisaDetails",
    data: {
      hName: "details",
      hProperties: open ? { open: true } : {},
    },
    children,
  };
}

function transformChildren(
  nodes: MdastNode[],
  parentType: string,
  parse: ParseFn | undefined,
  depth: number
): MdastNode[] {
  const result: MdastNode[] = [];
  const isBlockParent = BLOCK_PARENT_TYPES.has(parentType);

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];

    if (node.type === "html" && typeof node.value === "string") {
      const trimmed = node.value.replace(/\r\n?/g, "\n").trim();

      if (BR_TAG_RE.test(trimmed)) {
        result.push({ type: "break" });
        continue;
      }

      if (isBlockParent) {
        if (HR_TAG_RE.test(trimmed)) {
          result.push({ type: "thematicBreak" });
          continue;
        }

        // CommonMark HTML block type 6: `<hr>\ntext` without a separating blank line
        const leadingHr = HR_LEADING_BLOCK_RE.exec(trimmed);
        if (leadingHr) {
          result.push({ type: "thematicBreak" });
          result.push(...parseSnippet(parse, leadingHr[1], depth));
          continue;
        }

        // Single-node compact <details>...</details>
        const compactDetails = parseCompactDetails(trimmed);
        if (compactDetails) {
          const bodyNodes = parseSnippet(parse, compactDetails.body, depth);
          result.push(
            makeDetailsNode(
              compactDetails.open,
              compactDetails.summary,
              bodyNodes,
              parse,
              depth
            )
          );
          continue;
        }

        // Multi-block <details> ... </details>
        const openDetails = DETAILS_OPEN_RE.exec(trimmed);
        if (
          openDetails &&
          !/<\/?details\b/i.test(openDetails[3] ?? "")
        ) {
          let depthCount = 1;
          let closeIdx = -1;
          for (let j = i + 1; j < nodes.length; j++) {
            const candidate = nodes[j];
            if (
              candidate.type === "html" &&
              typeof candidate.value === "string"
            ) {
              const cTrim = candidate.value.replace(/\r\n?/g, "\n").trim();
              if (DETAILS_OPEN_RE.test(cTrim) && !parseCompactDetails(cTrim)) {
                depthCount++;
              } else if (DETAILS_CLOSE_RE.test(cTrim)) {
                depthCount--;
                if (depthCount === 0) {
                  closeIdx = j;
                  break;
                }
              }
            }
          }
          if (closeIdx !== -1) {
            const isOpen = Boolean(openDetails[1]);
            let summary = openDetails[2];
            const leadingBodyNodes: MdastNode[] = openDetails[3]
              ? parseSnippet(parse, openDetails[3], depth)
              : [];
            let innerStart = i + 1;
            if (summary === undefined && innerStart < closeIdx) {
              const firstInner = nodes[innerStart];
              if (
                firstInner.type === "html" &&
                typeof firstInner.value === "string"
              ) {
                const sumMatch = SUMMARY_ONLY_RE.exec(
                  firstInner.value.replace(/\r\n?/g, "\n").trim()
                );
                if (sumMatch) {
                  summary = sumMatch[1];
                  if (sumMatch[2]) {
                    leadingBodyNodes.push(
                      ...parseSnippet(parse, sumMatch[2], depth)
                    );
                  }
                  innerStart++;
                }
              }
            }
            const innerTransformed = transformChildren(
              nodes.slice(innerStart, closeIdx),
              "marisaDetails",
              parse,
              depth
            );
            result.push(
              makeDetailsNode(
                isOpen,
                summary,
                [...leadingBodyNodes, ...innerTransformed],
                parse,
                depth
              )
            );
            i = closeIdx;
            continue;
          }
        }
      }

      // Attribute-free paired inline tags (<kbd>, <sub>, <sup>, <mark>, <u>, <s>, <del>, <ins>)
      const openInline = SAFE_INLINE_OPEN_RE.exec(trimmed);
      if (openInline) {
        const tag = openInline[1].toLowerCase();
        const openRe = new RegExp(`^<${tag}>$`, "i");
        const closeRe = new RegExp(`^<\\/${tag}>$`, "i");
        let inlineDepth = 1;
        let closeIdx = -1;
        for (let j = i + 1; j < nodes.length; j++) {
          const candidate = nodes[j];
          if (candidate.type === "html" && typeof candidate.value === "string") {
            const cTrim = candidate.value.replace(/\r\n?/g, "\n").trim();
            if (openRe.test(cTrim)) {
              inlineDepth++;
            } else if (closeRe.test(cTrim)) {
              inlineDepth--;
              if (inlineDepth === 0) {
                closeIdx = j;
                break;
              }
            }
          }
        }
        if (closeIdx !== -1) {
          const innerTransformed = transformChildren(
            nodes.slice(i + 1, closeIdx),
            tag,
            parse,
            depth
          );
          result.push({
            type: "marisaSafeInline",
            data: { hName: tag },
            children: innerTransformed,
          });
          i = closeIdx;
          continue;
        }
      }
    }

    if (Array.isArray(node.children) && node.children.length > 0) {
      result.push({
        ...node,
        children: transformChildren(node.children, node.type, parse, depth),
      });
    } else {
      result.push(node);
    }
  }

  return result;
}

export function remarkSafeHtml(this: { parse?: ParseFn }) {
  const parse =
    typeof this?.parse === "function" ? this.parse.bind(this) : undefined;
  return (tree: MdastNode) => {
    if (Array.isArray(tree.children)) {
      tree.children = transformChildren(tree.children, "root", parse, 0);
    }
  };
}

const linkify = new LinkifyIt().tlds(["app", "dev", "tech", "online", "site", "xyz"], true);
const PROSE_BOUNDARY = /[，。！？；：、（）【】《》“”‘’]/u;

function bareDomainHref(raw: string, match = linkify.match(raw)?.[0]): string | undefined {
  // Avoid treating common source filenames as domains in chat.
  if (/^[^./]+\.(?:md|js|ts|py|sh|rs|go|cs|pl|rb|java|zip)$/i.test(raw)) return;
  if (match?.schema === "" && match.raw === raw && !raw.startsWith("//")) {
    return `https://${raw}`;
  }
}

function linkifyText(value: string): MdastNode[] {
  const nodes: MdastNode[] = [];
  let cursor = 0;
  let offset = 0;
  for (const part of value.split(PROSE_BOUNDARY)) {
    for (const match of linkify.match(part) ?? []) {
      const url = match.schema ? match.url : bareDomainHref(match.raw, match);
      if (!url || !sanitizeLinkHref(url)) continue;
      const start = offset + match.index;
      if (cursor < start) nodes.push({ type: "text", value: value.slice(cursor, start) });
      nodes.push({ type: "link", url, children: [{ type: "text", value: match.raw }] });
      cursor = offset + match.lastIndex;
    }
    offset += part.length + 1;
  }
  if (cursor < value.length) nodes.push({ type: "text", value: value.slice(cursor) });
  return nodes;
}

function expandLinks(node: MdastNode): MdastNode[] {
  if (node.type === "text" && node.value?.includes(".")) {
    return linkifyText(node.value);
  }
  if (node.type === "linkReference") return [node];
  if (node.type === "link" || node.type === "definition") {
    const label = node.children?.[0];
    // GFM literal links share their starting offset with their label. Explicit
    // Markdown and angle links have a delimiter before the label.
    if (
      label?.type === "text" &&
      label.value &&
      PROSE_BOUNDARY.test(label.value) &&
      node.position?.start.offset === label.position?.start.offset
    ) {
      return linkifyText(label.value);
    }
    if (node.url && !/^[a-z][\w+.-]*:/i.test(node.url)) {
      node.url = bareDomainHref(node.url) ?? node.url;
    }
    return [node];
  }
  if (node.children) node.children = node.children.flatMap(expandLinks);
  return [node];
}

export function remarkChatLinks() {
  return (tree: MdastNode) => {
    expandLinks(tree);
  };
}

// ---------------------------------------------------------------------------
// Footnote ID Namespacing rehype Plugin
// ---------------------------------------------------------------------------
// Scopes generated GFM footnote IDs, links, and aria-describedby references to
// each MarkdownRenderer instance so multiple messages with `[^1]` in the same
// scroll stream never collide or jump across messages.

function rewriteHastFootnotes(node: HastNode, scope: string): void {
  if (node.type === "element" && node.properties) {
    const props = node.properties;
    if (typeof props.id === "string") {
      if (props.id === "footnote-label") {
        props.id = `${scope}-footnote-label`;
      } else if (props.id.startsWith("user-content-fn")) {
        props.id = `${scope}-${props.id}`;
      }
    }
    if (typeof props.href === "string" && props.href.startsWith("#user-content-fn")) {
      props.href = `#${scope}-${props.href.slice(1)}`;
    }
    if (Array.isArray(props.ariaDescribedBy)) {
      props.ariaDescribedBy = props.ariaDescribedBy.map((entry) =>
        entry === "footnote-label" ? `${scope}-footnote-label` : entry
      );
    } else if (props.ariaDescribedBy === "footnote-label") {
      props.ariaDescribedBy = `${scope}-footnote-label`;
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      rewriteHastFootnotes(child, scope);
    }
  }
}

export function rehypeScopeFootnotes(options?: { scope?: string }) {
  const scope = options?.scope;
  return (tree: HastNode) => {
    if (!scope) return;
    rewriteHastFootnotes(tree, scope);
  };
}
