import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy, Image as ImageIcon } from "lucide-react";
import { invokeCmd } from "./tauri";
import { copyText } from "./browserCompat";
import {
  rehypeScopeFootnotes,
  remarkChatLinks,
  remarkSafeHtml,
  remarkSafeMath,
  sanitizeImageSrc,
  sanitizeLinkHref,
} from "./markdownPipeline";
import { copyMenuItem, offerContextMenu } from "./contextMenu";

type RemarkPlugins = React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"];
type RehypePlugins = React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"];

const REMARK_PLUGINS: RemarkPlugins = [
  remarkGfm,
  [remarkMath, { singleDollarTextMath: false }],
  remarkSafeMath,
  remarkSafeHtml,
  remarkChatLinks,
];

function markdownUrlTransform(url: string, key: string): string {
  if (key === "href") {
    return sanitizeLinkHref(url)?.href ?? "";
  }
  if (key === "src") {
    const safe = sanitizeImageSrc(url);
    if (!safe) return "";
    return safe.kind === "inline" ? safe.src : safe.href;
  }
  return "";
}

function extractNodeText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function extractCodeBlockMeta(children: React.ReactNode): {
  lang: string | null;
  rawCode: string;
} {
  let codeEl: React.ReactElement<{
    className?: string;
    children?: React.ReactNode;
  }> | null = null;

  const list = React.Children.toArray(children);
  for (const child of list) {
    if (
      React.isValidElement<{
        className?: string;
        children?: React.ReactNode;
      }>(child)
    ) {
      codeEl = child;
      break;
    }
  }

  const className = codeEl?.props.className ?? "";
  const langMatch = /\blanguage-([a-zA-Z0-9_+#.-]+)/.exec(className);
  const rawLang = langMatch?.[1] ?? null;
  const lang =
    rawLang && rawLang !== "math" && rawLang !== "plaintext" && rawLang !== "text"
      ? rawLang
      : null;

  const rawText = extractNodeText(codeEl ? codeEl.props.children : children);
  const rawCode = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;

  return { lang, rawCode };
}

const MarkdownCodeBlock: React.FC<React.ComponentPropsWithoutRef<"pre">> = ({
  children,
  className,
  ...rest
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const { lang, rawCode } = useMemo(
    () => extractCodeBlockMeta(children),
    [children]
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    void copyText(rawCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    });
  }, [rawCode]);

  return (
    <div
      className="marisa-md-codeblock"
      onContextMenu={(event) => offerContextMenu(event, [{ label: "复制代码", run: handleCopy }])}
    >
      <div className="marisa-md-codeblock-header">
        <span className="font-mono-code marisa-md-codeblock-lang">
          {lang ?? ""}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          title={copied ? "已复制" : "复制"}
          aria-label="复制代码"
          className="orca-icon-btn h-6 w-6 shrink-0"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-[var(--success-text)]" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
      <pre
        className={`font-mono-code ${className ?? ""}`.trim()}
        {...rest}
      >
        {children}
      </pre>
    </div>
  );
};

const InsideLinkContext = createContext(false);

const MarkdownImage: React.FC<{
  src?: string;
  alt?: string;
  title?: string;
}> = ({ src, alt, title }) => {
  const insideLink = useContext(InsideLinkContext);
  const [failed, setFailed] = useState(false);
  const safe = useMemo(() => sanitizeImageSrc(src), [src]);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!safe) {
    return alt ? <span>{alt}</span> : null;
  }

  if (safe.kind === "external") {
    const externalUrl = safe.href;
    const label = alt || externalUrl;
    if (insideLink) {
      return (
        <span
          title={title ?? externalUrl}
          className="marisa-md-external-img"
        >
          <ImageIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{label}</span>
        </span>
      );
    }
    return (
      <a
        href={externalUrl}
        target="_blank"
        rel="noopener noreferrer"
        title={title ?? externalUrl}
        className="marisa-md-external-img"
        onClick={(e) => {
          e.preventDefault();
          void invokeCmd("open_external_url", { url: externalUrl }).catch(
            () => {}
          );
        }}
      >
        <ImageIcon className="h-3.5 w-3.5 shrink-0" />
        <span>{label}</span>
      </a>
    );
  }

  if (failed) {
    return alt ? <span className="text-[var(--fg-3)]">{alt}</span> : null;
  }

  return (
    <img
      src={safe.src}
      alt={alt ?? ""}
      title={title}
      loading="lazy"
      className="marisa-md-img"
      onError={() => setFailed(true)}
    />
  );
};

const MARKDOWN_COMPONENTS: Components = {
  pre({ node: _node, children, ...props }) {
    return <MarkdownCodeBlock {...props}>{children}</MarkdownCodeBlock>;
  },
  table({ node: _node, children, ...props }) {
    return (
      <div className="marisa-md-table-wrap">
        <table {...props}>{children}</table>
      </div>
    );
  },
  a({ node: _node, href, title, children, ...props }) {
    const safe = sanitizeLinkHref(href);
    if (!safe) {
      return <span className="marisa-md-link-disabled">{children}</span>;
    }
    if (safe.kind === "hash") {
      return (
        <a href={safe.href} title={title} {...props}>
          <InsideLinkContext.Provider value={true}>
            {children}
          </InsideLinkContext.Provider>
        </a>
      );
    }
    return (
      <a
        href={safe.href}
        target="_blank"
        rel="noopener noreferrer"
        title={title ?? safe.href}
        onClick={(e) => {
          e.preventDefault();
          void invokeCmd("open_external_url", { url: safe.href }).catch(
            () => {}
          );
        }}
        {...props}
      >
        <InsideLinkContext.Provider value={true}>
          {children}
        </InsideLinkContext.Provider>
      </a>
    );
  },
  img({ node: _node, src, alt, title }) {
    return <MarkdownImage src={src} alt={alt} title={title} />;
  },
  input({ node: _node, type, checked }) {
    if (type !== "checkbox") return null;
    return (
      <input
        type="checkbox"
        checked={Boolean(checked)}
        readOnly
        disabled
        tabIndex={-1}
        className="marisa-md-checkbox"
      />
    );
  },
};

export interface MarkdownRendererProps {
  content: string;
  className?: string;
  copyLabel?: string;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(
  ({ content, className = "", copyLabel = "复制 Markdown" }) => {
    const rawId = useId();
    const footnoteScope = useMemo(
      () => `md-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`,
      [rawId]
    );
    const rehypePlugins: RehypePlugins = useMemo(
      () => [
        [rehypeKatex, { throwOnError: false, strict: false }],
        [rehypeHighlight, { detect: false, ignoreMissing: true }],
        [rehypeScopeFootnotes, { scope: footnoteScope }],
      ],
      [footnoteScope]
    );

    return (
      <div
        className={`marisa-markdown ${className}`.trim()}
        onContextMenu={(event) => offerContextMenu(event, [copyMenuItem(copyLabel, content)])}
      >
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={rehypePlugins}
          components={MARKDOWN_COMPONENTS}
          urlTransform={markdownUrlTransform}
        >
          {content}
        </ReactMarkdown>
      </div>
    );
  }
);

MarkdownRenderer.displayName = "MarkdownRenderer";

export const LightweightMarkdown = MarkdownRenderer;

export const DiffViewer: React.FC<{ diff: string }> = React.memo(({ diff }) => {
  const lines = React.useMemo(() => diff.split("\n"), [diff]);
  return (
    <pre className="font-mono-code max-h-80 overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] p-2.5 text-[12px] leading-5">
      {lines.map((line, idx) => {
        let cls = "text-[var(--fg-2)]";
        if (line.startsWith("+") && !line.startsWith("+++")) cls = "diff-line-add";
        else if (line.startsWith("-") && !line.startsWith("---")) cls = "diff-line-del";
        else if (line.startsWith("@@")) cls = "diff-line-hunk";
        return (
          <div key={idx} className={`px-1.5 whitespace-pre ${cls}`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
});

DiffViewer.displayName = "DiffViewer";
