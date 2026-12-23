import { TaskMentionIcon } from "./TaskMentionIcon";
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ImageStrip, imageTypes, readImages } from "./ImageAttachments";
import { createPortal } from "react-dom";
import {
  CornerDownRight,
  FileText,
  Folder,
  Laptop,
  ImagePlus,
  Loader2,
  MessageSquare,
  Minimize2,
  RefreshCw,
  Server,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ProjectFolder,
  ProjectTask,
  SkillCatalogItem,
  SshServer,
  WorkspacePathCandidate,
  WorkspacePathSearchKind,
  WorkspacePathSearchResult,
} from "@marisa/shared";
import {
  applyMentionSelection,
  applySlashSelection,
  buildMentionOptions,
  buildSlashOptions,
  btwPrefixLength,
  detectComposerTrigger,
  formatReferenceChipLabel,
  formatReferenceTitle,
  reconcileTrackedReferences,
  reconcileTrackedSkill,
  removeTrackedReference,
  removeTrackedSkill,
  type ComposerDraft,
  type ComposerMentionOption,
  type ComposerSlashOption,
  type ComposerTrigger,
  type MentionCategory,
} from "../lib/composer";
import { useComposerResize } from "../lib/useComposerResize";
import { ReferenceKindIcon } from "./UserMessageContent";

export interface ComposerInputHandle {
  readingImages: () => boolean;
  focus: () => void;
  triggerMention: () => void;
  triggerSlash: () => void;
}

export interface ComposerInputProps {
  messagesRef: React.RefObject<HTMLDivElement | null>;
  projectId: string | null;
  sessionId: string | null;
  preferredFolderId: string | null;
  folders: ProjectFolder[];
  servers: SshServer[];
  sessions: AgentSessionRecord[];
  tasks: ProjectTask[];
  draft: ComposerDraft;
  onChangeDraft: (next: ComposerDraft) => void;
  allowBtw?: boolean;
  allowRecap?: boolean;
  allowCompact?: boolean;
  disabled?: boolean;
  compact?: boolean;
  rows?: number;
  placeholder?: string;
  textareaClassName?: string;
  onSubmit: () => void;
  onSearchPaths?: (args: {
    projectId: string;
    folderId?: string | null;
    query?: string;
    kind?: WorkspacePathSearchKind;
    limit?: number;
  }) => Promise<WorkspacePathSearchResult>;
  onListSkills?: (args: {
    projectId?: string | null;
    folderId?: string | null;
  }) => Promise<SkillCatalogItem[]>;
}

interface TaggedPathsState {
  scopeKey: string;
  query: string;
  kind: WorkspacePathSearchKind;
  items: WorkspacePathCandidate[];
  truncated: boolean;
}

const MENTION_TABS: Array<{ id: MentionCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "file", label: "文件" },
  { id: "folder", label: "文件夹" },
  { id: "session", label: "对话" },
  { id: "task", label: "任务" },
];

export const ComposerInput = forwardRef<ComposerInputHandle, ComposerInputProps>(
  function ComposerInput(
    {
      messagesRef,
      projectId,
      sessionId,
      preferredFolderId,
      folders,
      servers,
      sessions,
      tasks,
      draft,
      onChangeDraft: updateDraft,
      allowBtw = false,
      allowRecap = false,
      allowCompact = false,
      disabled = false,
      compact = false,
      rows = 2,
      placeholder = "输入消息",
      textareaClassName = "",
      onSubmit,
      onSearchPaths,
      onListSkills,
    },
    ref
  ) {
    const { text: value, references, activeSkill } = draft;

    const anchorRef = useRef<HTMLDivElement | null>(null);
    const imagePicker = useRef<HTMLInputElement>(null);
    const latest = useRef({ sessionId, draft, updateDraft });
    latest.current = { sessionId, draft, updateDraft };
    const [imageError, setImageError] = useState("");
    const [dragging, setDragging] = useState(false);
    const pendingImages = useRef(Promise.resolve());
    const reading = useRef(0);
    const [loadingImages, setLoadingImages] = useState(false);
    const onChangeDraft = useCallback(
      (next: ComposerDraft) => {
        updateDraft(draft.images?.length ? { ...next, images: draft.images } : next);
      },
      [draft.images, updateDraft]
    );
    useEffect(() => {
      setImageError("");
      setDragging(false);
    }, [sessionId]);
    const attach = (files: File[]) => {
      if (disabled || !files.length) return;
      reading.current++;
      setLoadingImages(true);
      pendingImages.current = pendingImages.current
        .then(async () => {
          if (!anchorRef.current || latest.current.sessionId !== sessionId) return;
          setImageError("");
          const images = await readImages(files, latest.current.draft.images ?? []);
          const state = latest.current;
          if (anchorRef.current && state.sessionId === sessionId) {
            state.draft = { ...state.draft, images: [...(state.draft.images ?? []), ...images] };
            state.updateDraft(state.draft);
          }
        })
        .catch((error: Error) => {
          if (latest.current.sessionId === sessionId) setImageError(error.message);
        })
        .finally(() => {
          if (--reading.current === 0) setLoadingImages(false);
        });
    };

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const { textareaId, textareaStyle, handleProps } = useComposerResize(
      textareaRef,
      messagesRef
    );
    const popupRef = useRef<HTMLDivElement | null>(null);
    const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const isComposingRef = useRef(false);
    const pathReqSeqRef = useRef(0);
    const skillReqSeqRef = useRef(0);
    const pathDebounceRef = useRef<number | null>(null);

    const [caret, setCaret] = useState(0);
    const [focused, setFocused] = useState(false);
    const [isComposing, setIsComposing] = useState(false);
    const [dismissedKey, setDismissedKey] = useState<string | null>(null);
    const [mentionCategory, setMentionCategory] =
      useState<MentionCategory>("all");
    const [activeIndex, setActiveIndex] = useState(0);

    const [remotePathsState, setRemotePathsState] =
      useState<TaggedPathsState | null>(null);
    const [pathsLoading, setPathsLoading] = useState(false);
    const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
    const [skillsLoading, setSkillsLoading] = useState(false);
    const [skillsLoadedForKey, setSkillsLoadedForKey] = useState<string>("");

    const singleFolder = folders.length <= 1;
    const pathScopeKey = `${projectId ?? ""}:${sessionId ?? ""}:${preferredFolderId ?? ""}`;
    const skillScopeKey = `${projectId ?? ""}:${preferredFolderId ?? ""}`;

    // Reset transient autocomplete state when switching sessions, projects, or folders
    useEffect(() => {
      setDismissedKey(null);
      setMentionCategory("all");
      setActiveIndex(0);
      setRemotePathsState(null);
      setPathsLoading(false);
      setSkills([]);
      setSkillsLoadedForKey("");
      pathReqSeqRef.current += 1;
      skillReqSeqRef.current += 1;
      if (pathDebounceRef.current !== null) {
        window.clearTimeout(pathDebounceRef.current);
        pathDebounceRef.current = null;
      }
    }, [pathScopeKey]);

    const rawTrigger: ComposerTrigger | null = useMemo(() => {
      if (disabled || !focused || isComposing) return null;
      return detectComposerTrigger(value, caret, allowBtw);
    }, [disabled, focused, isComposing, value, caret, allowBtw]);

    const triggerKey = rawTrigger
      ? `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}`
      : null;

    const trigger: ComposerTrigger | null =
      rawTrigger && triggerKey !== dismissedKey ? rawTrigger : null;

    useEffect(() => {
      if (!rawTrigger && dismissedKey !== null) {
        setDismissedKey(null);
      }
    }, [rawTrigger, dismissedKey]);

    const prevTriggerKindRef = useRef<string | null>(null);
    useEffect(() => {
      const nextKind = trigger?.kind ?? null;
      if (nextKind === "mention" && prevTriggerKindRef.current !== "mention") {
        setMentionCategory("all");
      }
      prevTriggerKindRef.current = nextKind;
    }, [trigger?.kind]);

    const desiredPathKind: WorkspacePathSearchKind =
      mentionCategory === "file"
        ? "file"
        : mentionCategory === "folder"
        ? "folder"
        : "all";

    const activeMentionQuery = trigger?.kind === "mention" ? trigger.query : null;

    // Fetch workspace files & subdirectories when `@` is open
    useEffect(() => {
      if (pathDebounceRef.current !== null) {
        window.clearTimeout(pathDebounceRef.current);
        pathDebounceRef.current = null;
      }
      if (
        activeMentionQuery === null ||
        !projectId ||
        !onSearchPaths ||
        folders.length === 0 ||
        mentionCategory === "session" ||
        mentionCategory === "task"
      ) {
        pathReqSeqRef.current += 1;
        setPathsLoading(false);
        return;
      }

      const query = activeMentionQuery;
      const kind = desiredPathKind;
      const seq = ++pathReqSeqRef.current;
      const delay = query.length === 0 ? 0 : 80;
      setPathsLoading(true);

      pathDebounceRef.current = window.setTimeout(() => {
        pathDebounceRef.current = null;
        void onSearchPaths({
          projectId,
          folderId: preferredFolderId,
          query,
          kind,
          limit: 50,
        })
          .then((res) => {
            if (seq !== pathReqSeqRef.current) return;
            setRemotePathsState({
              scopeKey: pathScopeKey,
              query,
              kind,
              items: res.items,
              truncated: res.truncated,
            });
          })
          .catch(() => {
            if (seq !== pathReqSeqRef.current) return;
            setRemotePathsState({
              scopeKey: pathScopeKey,
              query,
              kind,
              items: [],
              truncated: false,
            });
          })
          .finally(() => {
            if (seq === pathReqSeqRef.current) {
              setPathsLoading(false);
            }
          });
      }, delay);

      return () => {
        if (pathDebounceRef.current !== null) {
          window.clearTimeout(pathDebounceRef.current);
          pathDebounceRef.current = null;
        }
      };
    }, [
      activeMentionQuery,
      projectId,
      preferredFolderId,
      pathScopeKey,
      folders.length,
      mentionCategory,
      desiredPathKind,
      onSearchPaths,
    ]);

    const pathsMatchCurrentQuery =
      remotePathsState !== null &&
      remotePathsState.scopeKey === pathScopeKey &&
      remotePathsState.query === activeMentionQuery &&
      remotePathsState.kind === desiredPathKind;

    const freshRemotePaths: WorkspacePathCandidate[] = pathsMatchCurrentQuery
      ? remotePathsState.items
      : [];
    const activePathsTruncated = Boolean(
      pathsMatchCurrentQuery && remotePathsState.truncated
    );

    // Fetch skills catalog when `/` opens
    const isSlashOpen = trigger?.kind === "slash";
    useEffect(() => {
      if (!isSlashOpen || !onListSkills) return;
      const seq = ++skillReqSeqRef.current;
      setSkillsLoading(true);
      void onListSkills({
        projectId,
        folderId: preferredFolderId,
      })
        .then((list) => {
          if (seq !== skillReqSeqRef.current) return;
          setSkills(list);
          setSkillsLoadedForKey(skillScopeKey);
        })
        .catch(() => {
          if (seq !== skillReqSeqRef.current) return;
          if (skillsLoadedForKey !== skillScopeKey) {
            setSkills([]);
          }
        })
        .finally(() => {
          if (seq === skillReqSeqRef.current) {
            setSkillsLoading(false);
          }
        });
    }, [
      isSlashOpen,
      projectId,
      preferredFolderId,
      skillScopeKey,
      skillsLoadedForKey,
      onListSkills,
    ]);

    const mentionOptions = useMemo(() => {
      if (!trigger || trigger.kind !== "mention") return [];
      return buildMentionOptions({
        query: trigger.query,
        category: mentionCategory,
        folders,
        servers,
        sessions,
        tasks,
        currentSessionId: sessionId,
        preferredFolderId,
        remotePaths: freshRemotePaths,
      });
    }, [
      trigger,
      mentionCategory,
      folders,
      servers,
      sessions,
      tasks,
      sessionId,
      preferredFolderId,
      freshRemotePaths,
    ]);

    const slashOptions = useMemo(() => {
      if (!trigger || trigger.kind !== "slash") return [];
      const inSidePrompt = allowBtw && btwPrefixLength(value.slice(0, trigger.start)) > 0;
      return buildSlashOptions({
        query: trigger.query,
        skills,
        allowBtw: allowBtw && !inSidePrompt,
        allowRecap: allowRecap && !inSidePrompt,
        allowCompact: allowCompact && !inSidePrompt,
      });
    }, [trigger, skills, allowBtw, allowRecap, allowCompact, value]);

    const optionCount =
      trigger?.kind === "mention"
        ? mentionOptions.length
        : trigger?.kind === "slash"
        ? slashOptions.length
        : 0;

    useEffect(() => {
      setActiveIndex(0);
    }, [triggerKey, mentionCategory]);

    useEffect(() => {
      if (optionCount > 0 && activeIndex >= optionCount) {
        setActiveIndex(0);
      }
    }, [optionCount, activeIndex]);

    useEffect(() => {
      if (!trigger || optionCount === 0) return;
      itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
    }, [trigger, activeIndex, optionCount]);

    // Position the portal popover above the composer container
    useLayoutEffect(() => {
      if (!trigger || !anchorRef.current || !popupRef.current) return;
      const position = () => {
        const anchor = anchorRef.current?.getBoundingClientRect();
        const popup = popupRef.current;
        if (!anchor || !popup) return;
        const margin = 8;
        const width = Math.min(
          Math.max(anchor.width, compact ? 248 : 320),
          window.innerWidth - margin * 2
        );
        const left = Math.max(
          margin,
          Math.min(anchor.left, window.innerWidth - width - margin)
        );
        const spaceAbove = Math.max(120, anchor.top - margin - 6);
        popup.style.left = `${Math.round(left)}px`;
        popup.style.width = `${Math.round(width)}px`;
        popup.style.bottom = `${Math.round(window.innerHeight - anchor.top + 8)}px`;
        popup.style.maxHeight = `${Math.min(320, Math.round(spaceAbove))}px`;
      };
      position();
      window.addEventListener("resize", position);
      document.addEventListener("scroll", position, true);
      return () => {
        window.removeEventListener("resize", position);
        document.removeEventListener("scroll", position, true);
      };
    }, [
      trigger,
      compact,
      optionCount,
      mentionCategory,
      textareaStyle.height,
      textareaStyle.maxHeight,
    ]);

    useEffect(() => {
      if (!trigger) return;
      const handleOutside = (e: PointerEvent) => {
        const target = e.target as Node;
        if (
          !popupRef.current?.contains(target) &&
          !anchorRef.current?.contains(target)
        ) {
          setFocused(false);
        }
      };
      document.addEventListener("pointerdown", handleOutside);
      return () => document.removeEventListener("pointerdown", handleOutside);
    }, [trigger]);

    const setCaretSoon = useCallback((nextPos: number) => {
      setCaret(nextPos);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      });
    }, []);

    const handleSelectMention = useCallback(
      (option: ComposerMentionOption) => {
        if (!trigger || trigger.kind !== "mention") return;
        const { nextText, nextCaret, nextReferences, limitReached } =
          applyMentionSelection(
            value,
            trigger,
            option.reference,
            singleFolder,
            references
          );
        if (limitReached) {
          if (triggerKey) setDismissedKey(triggerKey);
          return;
        }
        setDismissedKey(null);
        onChangeDraft({
          text: nextText,
          references: nextReferences,
          activeSkill: reconcileTrackedSkill(nextText, activeSkill),
        });
        setCaretSoon(nextCaret);
      },
      [
        trigger,
        triggerKey,
        value,
        singleFolder,
        references,
        activeSkill,
        onChangeDraft,
        setCaretSoon,
      ]
    );

    const handleSelectSlash = useCallback(
      (option: ComposerSlashOption) => {
        if (!trigger || trigger.kind !== "slash") return;
        const { nextText, nextCaret, nextSkill } = applySlashSelection(
          value,
          trigger,
          option
        );
        setDismissedKey(null);
        onChangeDraft({
          text: nextText,
          references: reconcileTrackedReferences(nextText, references),
          activeSkill: nextSkill,
        });
        setCaretSoon(nextCaret);
      },
      [trigger, value, references, onChangeDraft, setCaretSoon]
    );

    useImperativeHandle(
      ref,
      () => ({
        readingImages: () => reading.current > 0,
        focus: () => {
          textareaRef.current?.focus();
        },
        triggerMention: () => {
          if (disabled) return;
          const el = textareaRef.current;
          const pos = el?.selectionStart ?? value.length;
          const end = el?.selectionEnd ?? pos;
          const before = value.slice(0, pos);
          const after = value.slice(end);
          const prev = before.length > 0 ? before[before.length - 1]! : "";
          const padBefore = prev && /[A-Za-z0-9._%+-]/.test(prev) ? " " : "";
          const padAfter = after.length > 0 && !/^\s/.test(after) ? " " : "";
          const nextText = `${before}${padBefore}@${padAfter}${after}`;
          const nextPos = before.length + padBefore.length + 1;
          setDismissedKey(null);
          setFocused(true);
          onChangeDraft({
            text: nextText,
            references: reconcileTrackedReferences(nextText, references),
            activeSkill: reconcileTrackedSkill(nextText, activeSkill),
          });
          setCaretSoon(nextPos);
        },
        triggerSlash: () => {
          if (disabled) return;
          setDismissedKey(null);
          setFocused(true);
          const prefix = allowBtw ? btwPrefixLength(value) : 0;
          const trimmedStartIdx = prefix || value.length - value.trimStart().length;
          if (value[trimmedStartIdx] === "/") {
            setCaretSoon(trimmedStartIdx + 1);
            return;
          }
          const rest = value.slice(prefix);
          const padAfter = rest.length > 0 && !/^\s/.test(rest) ? " " : "";
          const nextText = `${value.slice(0, prefix)}/${padAfter}${rest}`;
          onChangeDraft({
            text: nextText,
            references: reconcileTrackedReferences(nextText, references),
            activeSkill: reconcileTrackedSkill(nextText, activeSkill),
          });
          setCaretSoon(prefix + 1);
        },
      }),
      [disabled, value, references, activeSkill, onChangeDraft, setCaretSoon, allowBtw]
    );

    const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const nextText = e.target.value;
      const nextCaret = e.target.selectionStart ?? nextText.length;
      setCaret(nextCaret);
      setDismissedKey(null);
      if (isComposingRef.current) {
        // Defer reference/skill pruning until IME composition finishes
        onChangeDraft({ text: nextText, references, activeSkill });
        return;
      }
      onChangeDraft({
        text: nextText,
        references: reconcileTrackedReferences(nextText, references),
        activeSkill: reconcileTrackedSkill(nextText, activeSkill),
      });
    };

    const syncCaret = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
      if (isComposingRef.current) return;
      const pos = e.currentTarget.selectionStart ?? value.length;
      setCaret(pos);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        isComposingRef.current ||
        e.nativeEvent.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }

      if (trigger) {
        if (e.key === "ArrowDown") {
          if (optionCount > 0) {
            e.preventDefault();
            setActiveIndex((prev) => (prev + 1) % optionCount);
          }
          return;
        }
        if (e.key === "ArrowUp") {
          if (optionCount > 0) {
            e.preventDefault();
            setActiveIndex((prev) => (prev <= 0 ? optionCount - 1 : prev - 1));
          }
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (triggerKey) setDismissedKey(triggerKey);
          return;
        }
        const plainTab =
          e.key === "Tab" &&
          !e.shiftKey &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey;
        const plainEnter =
          e.key === "Enter" &&
          !e.shiftKey &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey;
        if ((plainTab || plainEnter) && optionCount > 0) {
          e.preventDefault();
          if (trigger.kind === "mention") {
            const chosen = mentionOptions[activeIndex];
            if (chosen) handleSelectMention(chosen);
          } else {
            const chosen = slashOptions[activeIndex];
            if (chosen) handleSelectSlash(chosen);
          }
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        onSubmit();
      }
    };

    const hasAttachments = Boolean(activeSkill) || references.length > 0;
    const chipSizeClass = compact ? "text-[10.5px]" : "text-[11.5px]";

    return (
      <div
        ref={anchorRef}
        className={dragging ? "relative rounded-md outline-2 outline-[var(--info)]" : "relative"}
        onPaste={(e) => {
          const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
          if (images.length) {
            e.preventDefault();
            attach(images);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          if (e.dataTransfer.files.length) {
            e.preventDefault();
            setDragging(false);
            attach(Array.from(e.dataTransfer.files));
          }
        }}
      >
        <div
          {...handleProps}
          className="group absolute inset-x-0 bottom-full flex h-3 cursor-row-resize touch-none select-none items-center justify-center outline-none"
        >
          <span className="pointer-events-none h-[3px] w-9 rounded-full bg-[var(--border-strong)] transition-colors group-hover:bg-[var(--fg-4)] group-focus-visible:bg-[var(--fg-3)] group-active:bg-[var(--fg-3)]" />
        </div>
        <input
          ref={imagePicker}
          type="file"
          multiple
          accept={imageTypes.join(",")}
          hidden
          onChange={(e) => {
            attach(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button
          type="button"
          aria-label="添加图片"
          title="添加图片"
          disabled={disabled}
          className="orca-icon-btn absolute bottom-1 right-0 h-6 w-6"
          onClick={() => imagePicker.current?.click()}
          aria-busy={loadingImages}
        >
          {loadingImages ? <Loader2 size={15} className="animate-spin" /> : <ImagePlus size={15} />}
        </button>
        <ImageStrip
          images={draft.images}
          remove={(index) => {
            setImageError("");
            updateDraft({ ...draft, images: draft.images?.filter((_, i) => i !== index) });
          }}
        />
        {imageError && (
          <div role="alert" className="text-xs text-[var(--danger)]">
            {imageError}
          </div>
        )}
        {/* Selected Skill & Reference Chips */}
        {hasAttachments && (
          <div className="mb-1 flex flex-wrap items-center gap-1 px-1">
            {activeSkill && (
              <span
                title={activeSkill.skill.filePath}
                className={`font-mono-code inline-flex max-w-[200px] items-center gap-1 rounded-[6px] border border-[var(--violet)]/30 bg-[var(--violet-bg)] py-0.5 pr-1 pl-1.5 font-medium text-[var(--violet)] ${chipSizeClass}`}
              >
                <Sparkles className="h-3 w-3 shrink-0" />
                <span className="truncate">/{activeSkill.skill.name}</span>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const { nextText, nextSkill } = removeTrackedSkill(
                      value,
                      activeSkill
                    );
                    onChangeDraft({
                      text: nextText,
                      references: reconcileTrackedReferences(
                        nextText,
                        references
                      ),
                      activeSkill: nextSkill,
                    });
                    textareaRef.current?.focus();
                  }}
                  aria-label="移除 Skill"
                  className="rounded p-0.5 opacity-75 transition hover:bg-black/10 hover:opacity-100"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            )}
            {references.map((item) => (
              <span
                key={item.key}
                title={formatReferenceTitle(item.reference)}
                className={`inline-flex max-w-[220px] items-center gap-1 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] py-0.5 pr-1 pl-1.5 text-[var(--fg-2)] ${chipSizeClass}`}
              >
                <ReferenceKindIcon
                  kind={item.reference.kind}
                  className="h-3 w-3 shrink-0"
                />
                <span
                  className={`truncate ${
                    item.reference.kind === "file" ||
                    item.reference.kind === "folder" ||
                    item.reference.kind === "task"
                      ? "font-mono-code"
                      : ""
                  }`}
                >
                  {formatReferenceChipLabel(item.reference, singleFolder)}
                </span>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const { nextText, nextReferences } = removeTrackedReference(
                      value,
                      references,
                      item.key
                    );
                    onChangeDraft({
                      text: nextText,
                      references: nextReferences,
                      activeSkill: reconcileTrackedSkill(nextText, activeSkill),
                    });
                    textareaRef.current?.focus();
                  }}
                  aria-label="移除引用"
                  className="rounded p-0.5 text-[var(--fg-3)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          id={textareaId}
          ref={textareaRef}
          rows={rows}
          value={value}
          disabled={disabled}
          onFocus={(e) => {
            setFocused(true);
            setCaret(e.currentTarget.selectionStart ?? value.length);
          }}
          onBlur={() => {
            setFocused(false);
          }}
          style={{ paddingRight: 30, ...textareaStyle }}
          onChange={handleTextChange}
          onSelect={syncCaret}
          onKeyUp={syncCaret}
          onClick={syncCaret}
          onCompositionStart={() => {
            isComposingRef.current = true;
            setIsComposing(true);
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            setIsComposing(false);
            const nextText = e.currentTarget.value;
            const nextCaret = e.currentTarget.selectionStart ?? nextText.length;
            setCaret(nextCaret);
            onChangeDraft({
              text: nextText,
              references: reconcileTrackedReferences(nextText, references),
              activeSkill: reconcileTrackedSkill(nextText, activeSkill),
            });
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className={
            textareaClassName ||
            `w-full resize-none bg-transparent text-[var(--fg)] placeholder-[var(--fg-4)] outline-none disabled:opacity-50 ${
              compact
                ? "px-1 py-0.5 text-[12.5px] leading-relaxed"
                : "px-1.5 py-1 text-[13.5px] leading-relaxed"
            }`
          }
        />

        {trigger &&
          createPortal(
            <div
              ref={popupRef}
              role="listbox"
              aria-label={trigger.kind === "mention" ? "引用" : "Skill"}
              onMouseDown={(e) => e.preventDefault()}
              className="fixed z-[80] flex flex-col overflow-hidden rounded-[10px] border border-[var(--border-strong)] bg-[var(--popover)] shadow-[var(--shadow-popover)]"
            >
              {trigger.kind === "mention" && (
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-drawer)] px-2 py-1.5">
                  <div className="flex items-center gap-0.5">
                    {MENTION_TABS.map((tab) => {
                      const active = mentionCategory === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setMentionCategory(tab.id)}
                          className={`rounded-[6px] px-2 py-0.5 text-[11px] font-medium transition ${
                            active
                              ? "bg-[var(--surface-2)] text-[var(--fg)]"
                              : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                          }`}
                        >
                          {tab.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!pathsLoading && activePathsTruncated && (
                      <span className="rounded-[4px] bg-[var(--surface)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]">
                        部分结果
                      </span>
                    )}
                    {pathsLoading && (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--fg-3)]" />
                    )}
                  </div>
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto p-1">
                {trigger.kind === "mention" ? (
                  mentionOptions.length === 0 ? (
                    <div className="flex items-center justify-center gap-1.5 px-3 py-4 text-[12px] text-[var(--fg-3)]">
                      {pathsLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <span>无匹配</span>
                      )}
                    </div>
                  ) : (
                    mentionOptions.map((item, idx) => {
                      const active = idx === activeIndex;
                      return (
                        <button
                          key={item.key}
                          ref={(el) => {
                            itemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleSelectMention(item)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-left transition ${
                            active
                              ? "bg-[var(--surface-2)] text-[var(--fg)]"
                              : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            {item.category === "file" ? (
                              <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
                            ) : item.category === "folder" ? (
                              item.isRootFolder ? (
                                item.locationType === "ssh" ? (
                                  <Server className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
                                ) : (
                                  <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                                )
                              ) : (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                              )
                            ) : item.category === "session" ? (
                              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--violet)]" />
                            ) : (
                              <TaskMentionIcon status={item.status} />
                            )}

                            <div className="flex min-w-0 flex-col">
                              <span
                                className={`truncate text-[12px] font-medium ${
                                  item.category === "file" ||
                                  item.category === "folder"
                                    ? "font-mono-code"
                                    : ""
                                }`}
                              >
                                {item.label}
                              </span>
                              {item.subtitle && item.subtitle !== item.label && (
                                <span
                                  className={`truncate text-[10.5px] text-[var(--fg-3)] ${
                                    item.category === "file" ||
                                    item.category === "folder"
                                      ? "font-mono-code"
                                      : ""
                                  }`}
                                >
                                  {item.subtitle}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {mentionCategory === "all" && item.badge && (
                              <span className="rounded-[4px] bg-[var(--surface)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]">
                                {item.badge}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })
                  )
                ) : slashOptions.length === 0 ? (
                  <div className="flex items-center justify-center gap-1.5 px-3 py-4 text-[12px] text-[var(--fg-3)]">
                    {skillsLoading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <span>无可用 Skill</span>
                    )}
                  </div>
                ) : (
                  <>
                    {slashOptions.map((item, idx) => {
                      const active = idx === activeIndex;
                      return (
                        <button
                          key={item.key}
                          ref={(el) => {
                            itemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleSelectSlash(item)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-left transition ${
                            active
                              ? "bg-[var(--surface-2)] text-[var(--fg)]"
                              : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            {item.kind === "btw" ? (
                              <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                            ) : item.kind === "recap" ? (
                              <RefreshCw className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                            ) : item.kind === "compact" ? (
                              <Minimize2 className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--violet)]" />
                            )}
                            <div className="flex min-w-0 flex-col">
                              <span className="font-mono-code truncate text-[12px] font-medium">
                                {item.label}
                              </span>
                              {item.kind === "skill" && item.description && (
                                <span className="truncate text-[10.5px] text-[var(--fg-3)]">
                                  {item.description}
                                </span>
                              )}
                            </div>
                          </div>

                          {item.kind === "skill" && (
                            <span className="shrink-0 rounded-[4px] bg-[var(--surface)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]">
                              {item.scopeLabel}
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {skillsLoading && (
                      <div className="flex justify-center py-1 text-[var(--fg-3)]">
                        <Loader2 className="h-3 w-3 animate-spin" />
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>,
            document.body
          )}
      </div>
    );
  }
);
