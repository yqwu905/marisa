import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState, Compartment, Prec } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { rust } from "@codemirror/lang-rust";
import { python } from "@codemirror/lang-python";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";

function language(path: string) {
  switch (path.split(".").pop()?.toLowerCase()) {
    case "ts":
    case "tsx":
      return javascript({ typescript: true, jsx: path.endsWith("x") });
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
      return javascript({ jsx: true });
    case "py":
      return python();
    case "rs":
      return rust();
    case "htm":
    case "html":
      return html();
    case "css":
      return css();
    case "json":
      return json();
    case "md":
      return markdown();
    default:
      return [];
  }
}

export default function CodeEditor(props: {
  path: string;
  initial: string;
  onChange: (text: string) => void;
  save: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  current.current = props;
  useEffect(() => {
    const parent = host.current!;
    const theme = new Compartment();
    const scheme = () => (document.documentElement.classList.contains("dark") ? oneDark : []);
    const { initial, path } = current.current;
    const view = new EditorView({
      parent,
      doc: initial,
      extensions: [
        basicSetup,
        language(path),
        theme.of(scheme()),
        EditorState.tabSize.of(2),
        ...(initial.includes("\r\n") ? [EditorState.lineSeparator.of("\r\n")] : []),
        EditorView.theme({
          "&": { height: "100%", backgroundColor: "var(--code-bg)", color: "var(--fg)" },
          ".cm-scroller": {
            overflow: "auto",
            fontFamily: "'JetBrains Mono Variable',monospace",
            fontSize: "12.5px",
          },
          ".cm-gutters": {
            backgroundColor: "var(--bg-drawer)",
            borderColor: "var(--border)",
            color: "var(--fg-3)",
          },
        }),
        EditorView.contentAttributes.of({ "aria-label": "代码编辑器" }),
        Prec.highest(
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                current.current.save();
                return true;
              },
            },
          ])
        ),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) current.current.onChange(update.state.sliceDoc());
        }),
      ],
    });
    const observer = new MutationObserver(() => view.dispatch({ effects: theme.reconfigure(scheme()) }));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    view.focus();
    return () => {
      observer.disconnect();
      view.destroy();
    };
  }, []);
  return <div className="min-h-0 flex-1 overflow-hidden" ref={host} />;
}
