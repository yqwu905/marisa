import React, {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { FlaskConical, MessageSquare, Server } from "lucide-react";
import type {
  AgentSessionRecord,
  ProjectExperiment,
  ProjectTask,
  SshServer,
  ProjectFolder,
} from "@marisa/shared";
import {
  buildMentionOptions,
  detectComposerTrigger,
  scoreFuzzyMatch,
} from "../lib/composer";
import {
  editTaskText,
  parseTaskText,
  taskLink,
  updateTaskText,
  type TaskLinkKind,
} from "../lib/taskText";
import { TaskMentionIcon } from "./TaskMentionIcon";

interface Sources {
  sessions: AgentSessionRecord[];
  servers: SshServer[];
  tasks: ProjectTask[];
  experiments?: ProjectExperiment[] | null;
  openExperiment?: (id: string) => void;
  folders: ProjectFolder[];
  openSession?: (id: string) => void;
  openTask: (id: string) => void;
}
export const TaskMentions = createContext<Sources>({
  sessions: [],
  servers: [],
  tasks: [],
  folders: [],
  openTask: () => {},
});
const labels = {
  all: "全部",
  session: "会话",
  server: "服务器",
  task: "任务",
  experiment: "实验",
};
type Tab = keyof typeof labels;
type Option = {
  kind: TaskLinkKind;
  id: string;
  name: string;
  detail: string;
  score: number;
  status?: ProjectTask["status"];
};

export function taskOptions(
  sources: Sources,
  query: string,
  tab: Tab,
  exclude?: string
) {
  const options: Option[] = [];
  const params = {
    sessions: sources.sessions,
    folders: sources.folders,
    servers: sources.servers,
    query,
    currentSessionId: null,
    preferredFolderId: null,
    remotePaths: [],
    tasks: sources.tasks.filter((t) => t.id !== exclude),
    experiments: sources.experiments,
  };
  for (const category of ["session", "task", "experiment"] as const) {
    if (category === "experiment" && !sources.experiments) continue;
    if (tab !== "all" && tab !== category) continue;
    for (const item of buildMentionOptions({ ...params, category })) {
      const ref = item.reference;
      if (ref.kind === "session")
        options.push({
          kind: "session",
          id: ref.sessionId,
          name: ref.title,
          detail: item.subtitle,
          score: item.score,
        });
      if (ref.kind === "task" && item.category === "task")
        options.push({
          kind: "task",
          id: ref.taskId,
          name: ref.key,
          detail: ref.title,
          score: item.score,
          status: item.status,
        });
      if (ref.kind === "experiment")
        options.push({
          kind: "experiment",
          id: ref.experimentId,
          name: ref.key,
          detail: ref.title,
          score: item.score,
        });
    }
  }
  if (tab === "all" || tab === "server") {
    for (const s of sources.servers) {
      const score = Math.max(
        ...[s.name, s.host, s.username].map((field) =>
          scoreFuzzyMatch(field, query)
        )
      );
      if (score >= 0)
        options.push({
          kind: "server",
          id: s.id,
          name: s.name || s.host,
          detail: `${s.username}@${s.host}:${s.port}`,
          score,
        });
    }
  }
  // Interleave categories on bare @ so each is visible in the compact list.
  if (!query && tab === "all") {
    const ranks = { session: 0, server: 0, task: 0, experiment: 0 };
    for (const item of options) item.score = -ranks[item.kind]++;
  }
  return options.sort(
    (a, b) =>
      Number(a.status === "done") - Number(b.status === "done") ||
      (query || tab === "all" ? b.score - a.score : 0)
  );
}

export function TaskText({ value }: { value: string }) {
  const sources = useContext(TaskMentions);
  const [expanded, setExpanded] = useState<string | null>(null);
  const { text, links } = parseTaskText(value);
  const parts: React.ReactNode[] = [];
  let offset = 0;
  for (const { id, kind, start, end } of links) {
    parts.push(text.slice(offset, start));
    offset = end;
    const task = kind === "task" && sources.tasks.find((t) => t.id === id);
    const session =
      kind === "session" && sources.sessions.find((s) => s.id === id);
    const server =
      kind === "server" && sources.servers.find((s) => s.id === id);
    const experiment =
      kind === "experiment" && sources.experiments?.find((e) => e.id === id);
    if (!task && !session && !server && !experiment) {
      parts.push(text.slice(start, end));
      continue;
    }
    parts.push(
      <button
        type="button"
        key={start}
        className="inline rounded bg-[var(--info-bg)] px-1 text-[var(--info)] hover:underline"
        title={task ? parseTaskText(task.title).text : experiment ? experiment.name : labels[kind]}
        onClick={() => {
          if (task) sources.openTask(id);
          if (experiment) sources.openExperiment?.(id);
          if (session) sources.openSession?.(id);
          if (server) setExpanded(expanded === id ? null : id);
        }}
      >
        @
        {(task && task.key) ||
          (experiment && experiment.key) ||
          (session && session.title) ||
          (server && (server.name || server.host))}
        {server &&
          expanded === id &&
          ` · ${server.username}@${server.host}:${server.port}`}
      </button>
    );
  }
  return (
    <>
      {parts}
      {text.slice(offset)}
    </>
  );
}

type Field = HTMLInputElement | HTMLTextAreaElement;
interface Props {
  value: string;
  onChange: (raw: string) => void;
  placeholder: string;
  className: string;
  exclude?: string;
  rows?: number;
  autoFocus?: boolean;
  required?: boolean;
  disabled?: boolean;
  onEnter?: () => void;
}
export function TaskField({
  value,
  onChange,
  exclude,
  rows,
  onEnter,
  ...props
}: Props) {
  const sources = useContext(TaskMentions);
  const parsed = parseTaskText(value);
  const [caret, setCaret] = useState<number | null>(null);
  const [activeTab, setTab] = useState<Tab>("all");
  const tab = activeTab === "experiment" && !sources.experiments ? "all" : activeTab;
  const [index, setIndex] = useState(0);
  const field = useRef<Field | null>(null);
  const active = useRef<HTMLButtonElement>(null);
  const pending = useRef<number | null>(null);
  const trigger =
    caret === null ? null : detectComposerTrigger(parsed.text, caret);
  const open =
    trigger?.kind === "mention" &&
    !parsed.links.some(
      (l) => trigger.start >= l.start && trigger.start < l.end
    );
  const items = open ? taskOptions(sources, trigger.query, tab, exclude) : [];
  const current = Math.min(index, items.length - 1);
  useLayoutEffect(() => {
    if (pending.current !== null) {
      field.current?.setSelectionRange(pending.current, pending.current);
      pending.current = null;
    }
  }, [value]);
  useLayoutEffect(() => {
    if (open) active.current?.scrollIntoView?.({ block: "nearest" });
  }, [open, current, tab, caret]);

  function choose(item: Option) {
    if (!open || caret === null) return;
    const token = taskLink(item.kind, item.id, item.name);
    const space = /^\s/.test(parsed.text.slice(caret)) ? "" : " ";
    pending.current =
      trigger.start + parseTaskText(token).text.length + space.length;
    onChange(editTaskText(parsed, trigger.start, caret, token + space));
    setCaret(null);
    setTab("all");
    field.current?.focus();
  }
  const common = {
    ...props,
    "aria-label": props.placeholder,
    ref: (node: Field | null) => {
      field.current = node;
    },
    value: parsed.text,
    onChange: (e: React.ChangeEvent<Field>) => {
      const { value: next, selectionStart } = e.target;
      const pos = selectionStart ?? next.length;
      onChange(updateTaskText(parsed, next, pos));
      setCaret(pos);
      setIndex(0);
      if (!open) setTab("all");
    },
    onBlur: () => setCaret(null),
    onClick: (e: React.MouseEvent<Field>) =>
      setCaret(e.currentTarget.selectionStart),
    onKeyDown: (e: React.KeyboardEvent<Field>) => {
      if (e.nativeEvent.isComposing) return;
      if (open && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCaret(null);
        return;
      }
      if (
        open &&
        items.length &&
        ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(e.key)
      ) {
        e.preventDefault();
        if (e.key === "Enter" || e.key === "Tab") choose(items[current]!);
        else
          setIndex(
            (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
              items.length
          );
        return;
      }
      if (
        [
          "ArrowLeft",
          "ArrowRight",
          "Home",
          "End",
          "ArrowUp",
          "ArrowDown",
        ].includes(e.key)
      )
        setCaret(null);
      if (e.key === "Enter" && onEnter) {
        e.preventDefault();
        onEnter();
      }
    },
  };
  return (
    <div className="min-w-0 flex-1">
      {rows ? (
        <textarea rows={rows} {...common} />
      ) : (
        <input type="text" {...common} />
      )}
      {open && (
        <div
          className="mt-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1 text-[12px]"
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="flex flex-wrap items-center gap-0.5">
            {(Object.keys(labels) as Tab[]).map((t) => (
              (t !== "experiment" || sources.experiments) &&
              <button
                type="button"
                key={t}
                aria-pressed={tab === t}
                className="rounded px-1.5 py-1 text-[11.5px] aria-pressed:bg-[var(--surface-2)] aria-pressed:text-[var(--info)]"
                onClick={() => {
                  setTab(t);
                  setIndex(0);
                }}
              >
                {labels[t]}
              </button>
            ))}
          </div>
          <div
            className="max-h-36 overflow-y-auto"
            role="listbox"
            aria-label="引用"
          >
            {!items.length && (
              <div className="p-2 text-[var(--fg-3)]">无匹配结果</div>
            )}
            {items.map((item, i) => (
              <button
                type="button"
                role="option"
                aria-selected={current === i}
                key={item.kind + item.id}
                ref={current === i ? active : null}
                onClick={() => choose(item)}
                className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-[var(--surface-hover)] aria-selected:bg-[var(--surface-2)]"
              >
                {item.status ? (
                  <TaskMentionIcon status={item.status} />
                ) : item.kind === "experiment" ? (
                  <FlaskConical size={14} className="shrink-0 text-[var(--info)]" />
                ) : item.kind === "server" ? (
                  <Server size={14} className="shrink-0 text-[var(--info)]" />
                ) : (
                  <MessageSquare
                    size={14}
                    className="shrink-0 text-[var(--violet)]"
                  />
                )}
                <span className="min-w-0 truncate">{item.name}</span>
                <span className="max-w-[55%] shrink-0 truncate text-[11px] text-[var(--fg-3)]">
                  {item.detail}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
