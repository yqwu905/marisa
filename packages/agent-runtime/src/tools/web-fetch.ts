import type { McpFetch } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import type { guardedTools } from "../approval.js";

export const WEB_FETCH_TOOL_NAME = "web_fetch";

export const MAX_URL_LENGTH = 2_048;
export const MAX_REDIRECTS = 5;
export const MAX_RAW_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_CHARS = 12_000;
export const MIN_MAX_CHARS = 500;
export const MAX_CHARS_LIMIT = 50_000;
const CONNECT_TIMEOUT_MS = 10_000;
const TOTAL_TIMEOUT_MS = 25_000;

/** Tests can shorten deadlines and caps; production uses the constants above. */
export interface FetchLimits {
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxRawBytes?: number;
  maxRedirects?: number;
  defaultMaxChars?: number;
  maxCharsLimit?: number;
}

export interface WebFetchOptions {
  offset?: number;
  maxChars?: number;
}

export interface WebRedirectResult {
  response: Response;
  finalUrl: string;
  redirectCount: number;
}

export interface WebFetchResult {
  url: string;
  status: number;
  contentType: string;
  text: string;
  offset: number;
  maxChars: number;
  returnedChars: number;
  totalChars: number;
  truncated: boolean;
  nextOffset: number | null;
  rawTruncated: boolean;
  redirectCount: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIPPED_HEADERS = ["authorization", "cookie", "proxy-authorization"];
const BODY_HEADERS = ["content-length", "content-type", "content-encoding", "content-language", "content-location"];

function within(deadline: AbortSignal, signal?: AbortSignal | null) {
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

export function validateHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new Error(`URL must be between 1 and ${MAX_URL_LENGTH} characters.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid URL. Provide a valid public http:// or https:// URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}". Only http: and https: URLs are allowed.`);
  }
  return parsed;
}

/**
 * Follows up to `maxRedirects` HTTP/HTTPS redirects manually, allowing cross-origin hops
 * while stripping sensitive credentials (`Authorization`, `Cookie`, `Proxy-Authorization`)
 * whenever the origin changes.
 */
export async function webRedirectFetch(
  base: McpFetch,
  input: string | URL,
  init: RequestInit = {},
  maxRedirects = MAX_REDIRECTS,
): Promise<WebRedirectResult> {
  let url = input instanceof URL ? validateHttpUrl(input.href) : validateHttpUrl(input);
  const headers = new Headers(init.headers);
  const request: RequestInit = { ...init, headers, redirect: "manual" };

  for (let redirects = 0; ; redirects++) {
    const response = await base(url, request);
    const location = response.headers.get("location");
    const status = response.status;
    if (location === null || !REDIRECT_STATUSES.has(status)) {
      return { response, finalUrl: url.href, redirectCount: redirects };
    }
    await response.body?.cancel();
    if (redirects >= maxRedirects) {
      throw new Error(`Too many redirects (limit: ${maxRedirects}).`);
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new Error("Invalid redirect location URL.");
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new Error(`Unsupported redirect scheme "${next.protocol}". Only http: and https: redirects are allowed.`);
    }
    if (next.origin !== url.origin) {
      for (const header of CROSS_ORIGIN_STRIPPED_HEADERS) {
        headers.delete(header);
      }
    }
    const method = request.method?.toUpperCase() ?? "GET";
    if ((status === 303 && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST")) {
      request.method = "GET";
      delete request.body;
      for (const key of BODY_HEADERS) headers.delete(key);
    }
    url = next;
  }
}

function parseContentType(header: string | null): { mime: string; charset: string } {
  if (!header) return { mime: "", charset: "utf-8" };
  const parts = header.split(";").map(part => part.trim());
  const mime = (parts[0] ?? "").toLowerCase();
  let charset = "utf-8";
  for (const param of parts.slice(1)) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    if (param.slice(0, eq).trim().toLowerCase() === "charset") {
      const value = param.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (value) charset = value;
    }
  }
  return { mime, charset };
}

function isHtmlMime(mime: string) {
  return mime === "text/html" || mime === "application/xhtml+xml";
}

function isJsonMime(mime: string) {
  return mime === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(mime);
}

function isPlainTextMime(mime: string) {
  return mime === "text/plain" || mime === "text/markdown" || mime === "text/x-markdown";
}

function isSupportedMime(mime: string) {
  return !mime || isHtmlMime(mime) || isJsonMime(mime) || isPlainTextMime(mime);
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; rawTruncated: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), rawTruncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let rawTruncated = false;

  const readChunk = () => new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
    if (signal.aborted) {
      void reader.cancel().catch(() => {});
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      void reader.cancel().catch(() => {});
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });

  try {
    while (true) {
      const { done, value } = await readChunk();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        rawTruncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: combined, rawTruncated };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  laquo: "«",
  raquo: "»",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X"
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function extractAttr(tagBody: string, attrName: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = re.exec(tagBody);
  if (!match) return undefined;
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
}

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "canvas", "iframe", "head"]);
const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "nav", "aside",
  "figure", "figcaption", "address", "details", "summary", "dl", "dt", "dd",
]);
const HEADING_LEVELS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/**
 * Pure-TypeScript, linear-time HTML-to-Markdown converter with zero native dependencies.
 * Runs identically in Node and the compiled Bun standalone binary.
 */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  const out: string[] = [];
  let title = "";
  let inTitle = false;
  let skipTag: string | null = null;
  let skipDepth = 0;
  let preDepth = 0;
  let codeInline = false;
  let blockquoteDepth = 0;
  const listStack: Array<{ type: "ul" | "ol"; index: number }> = [];
  const linkStack: Array<{ href: string | null; startLen: number }> = [];
  let inTableRow = false;
  let tableCells: string[] = [];
  let inCell = false;
  let cellBuf = "";

  const pushText = (chunk: string) => {
    if (inCell) {
      cellBuf += chunk;
    } else {
      out.push(chunk);
    }
  };

  const ensureBlankLine = () => {
    if (inCell) return;
    const tail = out.slice(-3).join("");
    if (tail.length === 0) return;
    if (!tail.endsWith("\n\n")) {
      out.push(tail.endsWith("\n") ? "\n" : "\n\n");
    }
  };

  const ensureNewline = () => {
    if (inCell) return;
    const tail = out.slice(-2).join("");
    if (tail.length > 0 && !tail.endsWith("\n")) {
      out.push("\n");
    }
  };

  const resolveLink = (href: string): string | null => {
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith("#") || /^javascript:/i.test(trimmed) || /^data:/i.test(trimmed)) {
      return null;
    }
    if (!baseUrl) return trimmed;
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  };

  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = html.indexOf("<", i);
    const textEnd = lt === -1 ? len : lt;

    if (textEnd > i) {
      const rawText = html.slice(i, textEnd);
      if (inTitle) {
        title += decodeHtmlEntities(rawText);
      } else if (!skipTag) {
        const decoded = decodeHtmlEntities(rawText);
        if (preDepth > 0) {
          pushText(decoded);
        } else {
          const collapsed = decoded.replace(/[\t\r\n\f ]+/g, " ");
          if (collapsed === " ") {
            const prev = inCell ? cellBuf : (out[out.length - 1] ?? "");
            if (prev && !prev.endsWith(" ") && !prev.endsWith("\n")) {
              pushText(" ");
            }
          } else if (collapsed.length > 0) {
            pushText(collapsed);
          }
        }
      }
    }

    if (lt === -1) break;

    // HTML comments
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    // Doctype / processing instructions
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    const tagContent = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!tagContent) continue;

    const isClosing = tagContent.startsWith("/");
    const selfClosing = !isClosing && tagContent.endsWith("/");
    const clean = tagContent.replace(/^\/|\/$/g, "").trim();
    const spaceIdx = clean.search(/[\s/]/);
    const tagName = (spaceIdx === -1 ? clean : clean.slice(0, spaceIdx)).toLowerCase();
    const attrPart = spaceIdx === -1 ? "" : clean.slice(spaceIdx);

    if (tagName === "title") {
      if (!isClosing && !selfClosing) inTitle = true;
      else if (isClosing) inTitle = false;
      continue;
    }

    if (skipTag) {
      if (tagName === skipTag) {
        if (isClosing) {
          skipDepth--;
          if (skipDepth <= 0) {
            skipTag = null;
            skipDepth = 0;
          }
        } else if (!selfClosing) {
          skipDepth++;
        }
      }
      continue;
    }

    if (!isClosing && SKIP_TAGS.has(tagName)) {
      if (!selfClosing) {
        skipTag = tagName;
        skipDepth = 1;
      }
      continue;
    }

    // Headings
    if (Object.hasOwn(HEADING_LEVELS, tagName)) {
      const level = HEADING_LEVELS[tagName];
      if (!isClosing) {
        ensureBlankLine();
        pushText("#".repeat(level) + " ");
      } else {
        ensureBlankLine();
      }
      continue;
    }

    // Line breaks and horizontal rules
    if (tagName === "br") {
      pushText(inCell ? " " : "\n");
      continue;
    }
    if (tagName === "hr") {
      ensureBlankLine();
      pushText("---");
      ensureBlankLine();
      continue;
    }

    // Preformatted & code blocks
    if (tagName === "pre") {
      if (!isClosing) {
        ensureBlankLine();
        preDepth++;
        pushText("```\n");
      } else if (preDepth > 0) {
        preDepth--;
        const tail = out[out.length - 1] ?? "";
        if (!tail.endsWith("\n")) pushText("\n");
        pushText("```");
        ensureBlankLine();
      }
      continue;
    }
    if (tagName === "code" && preDepth === 0) {
      if (!isClosing && !codeInline) {
        codeInline = true;
        pushText("`");
      } else if (isClosing && codeInline) {
        codeInline = false;
        pushText("`");
      }
      continue;
    }

    // Blockquotes
    if (tagName === "blockquote") {
      if (!isClosing) {
        ensureBlankLine();
        blockquoteDepth++;
        pushText("> ".repeat(blockquoteDepth));
      } else if (blockquoteDepth > 0) {
        blockquoteDepth--;
        ensureBlankLine();
      }
      continue;
    }

    // Lists
    if (tagName === "ul" || tagName === "ol") {
      if (!isClosing) {
        if (listStack.length === 0) ensureBlankLine();
        else ensureNewline();
        listStack.push({ type: tagName, index: 0 });
      } else if (listStack.length > 0) {
        listStack.pop();
        if (listStack.length === 0) ensureBlankLine();
      }
      continue;
    }
    if (tagName === "li") {
      if (!isClosing) {
        ensureNewline();
        const indent = "  ".repeat(Math.max(0, listStack.length - 1));
        const current = listStack[listStack.length - 1];
        if (current?.type === "ol") {
          current.index += 1;
          pushText(`${indent}${current.index}. `);
        } else {
          pushText(`${indent}- `);
        }
      } else {
        ensureNewline();
      }
      continue;
    }

    // Links
    if (tagName === "a") {
      if (!isClosing && !selfClosing) {
        const href = extractAttr(attrPart, "href");
        const resolved = href ? resolveLink(href) : null;
        if (resolved && !inCell) {
          pushText("[");
          linkStack.push({ href: resolved, startLen: out.length });
        } else {
          linkStack.push({ href: null, startLen: out.length });
        }
      } else if (isClosing && linkStack.length > 0) {
        const entry = linkStack.pop()!;
        if (entry.href && !inCell) {
          const linkText = out.slice(entry.startLen).join("").trim();
          if (!linkText) {
            out.length = entry.startLen - 1;
          } else if (linkText === entry.href) {
            out.length = entry.startLen - 1;
            pushText(entry.href);
          } else {
            pushText(`](${entry.href})`);
          }
        }
      }
      continue;
    }

    // Inline emphasis
    if (tagName === "strong" || tagName === "b") {
      pushText("**");
      continue;
    }
    if (tagName === "em" || tagName === "i") {
      pushText("*");
      continue;
    }

    // Tables
    if (tagName === "table") {
      ensureBlankLine();
      continue;
    }
    if (tagName === "tr") {
      if (!isClosing) {
        inTableRow = true;
        tableCells = [];
      } else if (inTableRow) {
        if (inCell) {
          tableCells.push(cellBuf.trim());
          cellBuf = "";
          inCell = false;
        }
        if (tableCells.length > 0) {
          ensureNewline();
          out.push("| " + tableCells.join(" | ") + " |\n");
        }
        inTableRow = false;
        tableCells = [];
      }
      continue;
    }
    if ((tagName === "td" || tagName === "th") && inTableRow) {
      if (!isClosing) {
        inCell = true;
        cellBuf = "";
      } else if (inCell) {
        tableCells.push(cellBuf.replace(/\|/g, "\\|").trim());
        cellBuf = "";
        inCell = false;
      }
      continue;
    }

    // Generic block elements
    if (BLOCK_TAGS.has(tagName)) {
      ensureBlankLine();
    }
  }

  let result = out.join("")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const cleanTitle = title.replace(/\s+/g, " ").trim();
  if (cleanTitle && !result.startsWith("# ") && !result.toLowerCase().startsWith(cleanTitle.toLowerCase())) {
    result = result ? `# ${cleanTitle}\n\n${result}` : `# ${cleanTitle}`;
  }
  return result;
}

export async function fetchWeb(
  rawUrl: string,
  options: WebFetchOptions = {},
  signal?: AbortSignal,
  baseFetch?: McpFetch | null,
  limits: FetchLimits = {},
): Promise<WebFetchResult> {
  if (!baseFetch) {
    throw new Error("web_fetch requires a configured desktop fetch proxy (fetchProxyUrl is missing).");
  }
  const url = validateHttpUrl(rawUrl);
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const maxCharsLimit = limits.maxCharsLimit ?? MAX_CHARS_LIMIT;
  const defaultMaxChars = limits.defaultMaxChars ?? DEFAULT_MAX_CHARS;
  const maxChars = Math.min(maxCharsLimit, Math.max(1, Math.floor(options.maxChars ?? defaultMaxChars)));
  const maxRawBytes = limits.maxRawBytes ?? MAX_RAW_BYTES;
  const maxRedirects = limits.maxRedirects ?? MAX_REDIRECTS;

  const totalDeadline = AbortSignal.timeout(limits.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
  const connectDeadline = AbortSignal.timeout(limits.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  const totalSignal = within(totalDeadline, signal);
  const connectSignal = within(connectDeadline, totalSignal);
  connectSignal.throwIfAborted();

  let redirectResult: WebRedirectResult;
  try {
    redirectResult = await webRedirectFetch(baseFetch, url, {
      method: "GET",
      headers: {
        "Accept": "text/markdown, text/html;q=0.9, text/plain;q=0.8, application/json;q=0.8, */*;q=0.1",
        "User-Agent": "Marisa/1.0",
      },
      signal: connectSignal,
    }, maxRedirects);
  } catch (error) {
    signal?.throwIfAborted();
    if (connectDeadline.aborted) {
      throw new Error(`Timed out connecting to ${url.href}. Check the network or proxy settings.`, { cause: error });
    }
    if (totalDeadline.aborted) {
      throw new Error(`Timed out fetching ${url.href}.`, { cause: error });
    }
    throw new Error(`Failed to fetch ${url.href}: ${errorMessage(error)}`, { cause: error });
  }

  const { response, finalUrl, redirectCount } = redirectResult;
  const status = response.status;
  const rawContentType = response.headers.get("content-type");
  const { mime, charset } = parseContentType(rawContentType);

  if (status >= 400) {
    await response.body?.cancel().catch(() => {});
    if (status === 407) {
      throw new Error(`Proxy authentication failed (HTTP 407) while fetching ${finalUrl}.`);
    }
    if (status === 502) {
      throw new Error(`Fetch blocked or upstream unavailable (HTTP 502) for ${finalUrl}.`);
    }
    throw new Error(`HTTP ${status} fetching ${finalUrl}.`);
  }

  if (!isSupportedMime(mime)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Unsupported content type "${mime}". web_fetch supports HTML, plain text, Markdown, and JSON.`);
  }

  let bytes: Uint8Array;
  let rawTruncated: boolean;
  try {
    ({ bytes, rawTruncated } = await readBoundedBody(response, maxRawBytes, totalSignal));
  } catch (error) {
    signal?.throwIfAborted();
    if (totalDeadline.aborted) {
      throw new Error(`Timed out reading response from ${finalUrl}.`, { cause: error });
    }
    throw new Error(`Failed reading response from ${finalUrl}: ${errorMessage(error)}`, { cause: error });
  }

  if (!mime && bytes.includes(0)) {
    throw new Error("Unsupported binary response content. web_fetch supports HTML, plain text, Markdown, and JSON.");
  }

  const decoded = decodeBytes(bytes, charset);
  let extracted: string;
  if (isHtmlMime(mime)) {
    extracted = htmlToMarkdown(decoded, finalUrl);
  } else if (isJsonMime(mime)) {
    try {
      extracted = JSON.stringify(JSON.parse(decoded), null, 2);
    } catch {
      extracted = decoded;
    }
  } else {
    extracted = decoded;
  }

  const totalChars = extracted.length;
  const safeOffset = Math.min(offset, totalChars);
  const slice = extracted.slice(safeOffset, safeOffset + maxChars);
  const endOffset = safeOffset + slice.length;
  const truncated = endOffset < totalChars || rawTruncated;
  const nextOffset = endOffset < totalChars ? endOffset : null;

  return {
    url: finalUrl,
    status,
    contentType: mime || "text/plain",
    text: slice,
    offset: safeOffset,
    maxChars,
    returnedChars: slice.length,
    totalChars,
    truncated,
    nextOffset,
    rawTruncated,
    redirectCount,
  };
}

function formatFetchOutput(result: WebFetchResult): string {
  const endOffset = result.offset + result.returnedChars;
  const header = [
    `URL: ${result.url}`,
    `Status: ${result.status}`,
    `Content-Type: ${result.contentType}`,
    `Range: ${result.offset}-${endOffset} of ${result.totalChars} chars (truncated: ${result.truncated}${result.nextOffset !== null ? `, nextOffset: ${result.nextOffset}` : ""})`,
  ];
  if (result.rawTruncated) {
    header.push("[Raw response exceeded 2 MiB and was truncated during download.]");
  }
  return result.text ? `${header.join("\n")}\n\n${result.text}` : header.join("\n");
}

export function webFetchTool(
  guarded: ReturnType<typeof guardedTools>,
  baseFetch: McpFetch | null,
  limits: FetchLimits = {},
) {
  return guarded({
    name: WEB_FETCH_TOOL_NAME,
    label: WEB_FETCH_TOOL_NAME,
    description: "Fetch a public HTTP or HTTPS web page through Marisa's proxy and return clean Markdown, plain text, or JSON with pagination support.",
    promptSnippet: "Fetch public web pages, documentation, or JSON endpoints with offset/maxChars pagination.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    parameters: Type.Object({
      url: Type.String({
        minLength: 1,
        maxLength: MAX_URL_LENGTH,
        description: "Public http:// or https:// URL to fetch. Omit secrets and private context.",
      }),
      offset: Type.Optional(Type.Integer({
        minimum: 0,
        description: "Character offset into the extracted content for pagination (default 0).",
      })),
      maxChars: Type.Optional(Type.Integer({
        minimum: MIN_MAX_CHARS,
        maximum: MAX_CHARS_LIMIT,
        description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}, max ${MAX_CHARS_LIMIT}).`,
      })),
    }, { additionalProperties: false }),
    async execute(_id, { url, offset, maxChars }, signal) {
      const result = await fetchWeb(url, { offset, maxChars }, signal, baseFetch, limits);
      return {
        content: [{ type: "text", text: formatFetchOutput(result) }],
        details: {
          url: result.url,
          status: result.status,
          contentType: result.contentType,
          offset: result.offset,
          maxChars: result.maxChars,
          returnedChars: result.returnedChars,
          totalChars: result.totalChars,
          truncated: result.truncated,
          nextOffset: result.nextOffset,
          rawTruncated: result.rawTruncated,
          redirectCount: result.redirectCount,
        },
      };
    },
  });
}
