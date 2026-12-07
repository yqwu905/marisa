import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, GitFork, Loader2 } from "lucide-react";
import { copyText as copyToClipboard } from "../lib/browserCompat";

export interface MessageActionBarProps {
  canCopy: boolean;
  copyText: string;
  canFork?: boolean;
  forking?: boolean;
  forkDisabled?: boolean;
  compact?: boolean;
  onFork?: () => void;
}

export const MessageActionBar: React.FC<MessageActionBarProps> = ({
  canCopy,
  copyText,
  canFork = false,
  forking = false,
  forkDisabled = false,
  compact = false,
  onFork,
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!canCopy) return;
    void copyToClipboard(copyText).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (typeof window !== "undefined") {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, 1500);
      }
    });
  }, [canCopy, copyText]);

  const showFork = Boolean(canFork && onFork);
  if (!canCopy && !showFork) return null;

  const btnSize = compact ? "h-5.5 w-5.5" : "h-6 w-6";
  const iconSize = compact ? "h-3 w-3" : "h-3.5 w-3.5";

  return (
    <div
      data-message-actions="true"
      className="-ml-1 inline-flex items-center gap-0.5"
    >
      {canCopy && (
        <button
          type="button"
          onClick={handleCopy}
          title={copied ? "已复制" : "复制"}
          aria-label={copied ? "已复制" : "复制"}
          data-action="copy"
          className={`orca-icon-btn ${btnSize}`}
        >
          {copied ? (
            <Check className={`${iconSize} text-[var(--success-text)]`} />
          ) : (
            <Copy className={iconSize} />
          )}
        </button>
      )}
      {showFork && (
        <button
          type="button"
          onClick={onFork}
          disabled={forking || forkDisabled}
          title="Fork 新会话"
          aria-label="Fork 新会话"
          data-action="fork"
          className={`orca-icon-btn ${btnSize} disabled:cursor-not-allowed disabled:opacity-45`}
        >
          {forking ? (
            <Loader2 className={`${iconSize} animate-spin`} />
          ) : (
            <GitFork className={iconSize} />
          )}
        </button>
      )}
    </div>
  );
};
