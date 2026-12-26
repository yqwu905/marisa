import React, { useMemo } from "react";
import {
  CheckSquare,
  FileText,
  FlaskConical,
  Folder,
  MessageSquare,
  Sparkles,
} from "lucide-react";
import type { PromptReference } from "@marisa/shared";
import { LightweightMarkdown } from "../lib/markdown";
import {
  formatReferenceChipLabel,
  formatReferenceTitle,
  parseUserMessageDecorations,
  promptReferenceKey,
} from "../lib/composer";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";
import { useExperiments } from "../lib/experiments";

import { ImageStrip } from "./ImageAttachments";

interface UserMessageContentProps {
  images?: import("@marisa/shared").PromptImage[];
  content: string;
  compact?: boolean;
  className?: string;
}

export function ReferenceKindIcon({
  kind,
  className = "h-3 w-3 shrink-0",
}: {
  kind: PromptReference["kind"];
  className?: string;
}) {
  switch (kind) {
    case "file":
      return <FileText className={`${className} text-[var(--info)]`} />;
    case "folder":
      return <Folder className={`${className} text-[var(--warning)]`} />;
    case "session":
      return <MessageSquare className={`${className} text-[var(--violet)]`} />;
    case "task":
      return <CheckSquare className={`${className} text-[var(--success)]`} />;
    case "experiment":
      return <FlaskConical className={`${className} text-[var(--info)]`} />;
  }
}

export function ReferenceLabel({
  reference,
  singleFolder = false,
}: {
  reference: PromptReference;
  singleFolder?: boolean;
}) {
  const label = formatReferenceChipLabel(reference, singleFolder);
  const { experiments, openExperiment } = useExperiments();
  if (reference.kind === "experiment" && experiments?.some((e) => e.id === reference.experimentId)) {
    return (
      <button
        type="button"
        className="font-mono-code truncate hover:text-[var(--info)] hover:underline"
        onClick={() => openExperiment(reference.experimentId)}
      >
        {label}
      </button>
    );
  }
  return (
    <span className={reference.kind === "session" ? "truncate" : "font-mono-code truncate"}>
      {label}
    </span>
  );
}

export const UserMessageContent: React.FC<UserMessageContentProps> = ({
  content,
  images,
  compact = false,
  className,
}) => {
  const parsed = useMemo(() => parseUserMessageDecorations(content), [content]);
  const hasDecorations = Boolean(parsed.skill) || parsed.references.length > 0;
  const chipTextClass = compact ? "text-[10.5px]" : "text-[11px]";

  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      onContextMenu={(event) => offerContextMenu(event, [copyMenuItem("复制消息", parsed.body || content)])}
    >
      <ImageStrip images={images} />
      {hasDecorations && (
        <div className="flex flex-wrap items-center gap-1">
          {parsed.skill && (
            <span
              title={parsed.skill.location || `/${parsed.skill.name}`}
              onContextMenu={(event) => offerContextMenu(event, [
                copyMenuItem("复制技能名称", `/${parsed.skill?.name}`),
              ])}
              className={`font-mono-code inline-flex max-w-full items-center gap-1 rounded-[5px] border border-[var(--violet)]/25 bg-[var(--violet-bg)] px-1.5 py-0.5 font-medium text-[var(--violet)] ${chipTextClass}`}
            >
              <Sparkles className="h-3 w-3 shrink-0" />
              <span className="truncate">/{parsed.skill.name}</span>
            </span>
          )}
          {parsed.references.map((ref) => (
            <span
              key={promptReferenceKey(ref)}
              title={formatReferenceTitle(ref)}
              onContextMenu={(event) => offerContextMenu(event, [
                copyMenuItem("复制引用", formatReferenceTitle(ref)),
              ])}
              className={`inline-flex max-w-[240px] items-center gap-1 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-2)] ${chipTextClass}`}
            >
              <ReferenceKindIcon kind={ref.kind} className="h-3 w-3 shrink-0" />
              <ReferenceLabel reference={ref} />
            </span>
          ))}
        </div>
      )}

      {parsed.body.trim().length > 0 && (
        <LightweightMarkdown content={parsed.body} className={className} copyLabel="复制消息" />
      )}
    </div>
  );
};
