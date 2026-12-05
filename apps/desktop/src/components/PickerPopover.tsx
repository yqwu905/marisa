import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import {
  computePickerMenuPosition,
  getNextOptionIndex,
  type PickerVariant,
} from "../lib/picker";

export interface PickerPopoverProps {
  label: string;
  valueLabel?: string;
  title?: string;
  variant?: PickerVariant;
  className?: string;
  toneClassName?: string;
  menuMinWidth?: number;
  disabled?: boolean;
  triggerContent: ReactNode;
  children: (controls: { close: () => void }) => ReactNode;
}

export function PickerPopover({
  label,
  valueLabel,
  title,
  variant = "field",
  className = "",
  toneClassName,
  menuMinWidth = 140,
  disabled = false,
  triggerContent,
  children,
}: PickerPopoverProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const isOpen = open && !disabled;

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useLayoutEffect(() => {
    if (!isOpen || !trigger.current || !menu.current) return;
    const position = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const popup = menu.current;
      if (!anchor || !popup) return;
      Object.assign(
        popup.style,
        computePickerMenuPosition({
          anchor,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          variant,
          minMenuWidth: menuMinWidth,
        })
      );
    };
    position();
    const first =
      menu.current.querySelector<HTMLElement>('[aria-selected="true"]') ??
      menu.current.querySelector<HTMLElement>('[role="option"]') ??
      menu.current;
    first?.focus();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [isOpen, variant, menuMinWidth]);

  useEffect(() => {
    if (!isOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [isOpen]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
      return;
    }
    const choices = Array.from(
      menu.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []
    );
    const index = choices.indexOf(document.activeElement as HTMLElement);
    const next = getNextOptionIndex(event.key, index, choices.length);
    if (next === null) return;
    event.preventDefault();
    choices[next]?.focus();
  }

  const composerTone =
    toneClassName ??
    "text-[var(--fg-2)] hover:text-[var(--fg)] aria-expanded:text-[var(--fg)]";

  const hasCustomTextSize = /\btext-(?:\[\d|xs\b|sm\b|base\b|lg\b|xl\b)/.test(
    className
  );
  const fieldTextSize = hasCustomTextSize ? "" : "text-[12.5px]";

  const triggerClass =
    variant === "composer"
      ? `flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 py-1 text-left text-[12px] font-medium outline-none transition hover:bg-[var(--surface-2)] aria-expanded:bg-[var(--surface-2)] focus-visible:bg-[var(--surface-2)] focus-visible:ring-1 focus-visible:ring-[var(--fg-3)] disabled:cursor-not-allowed disabled:opacity-50 ${composerTone} ${className}`
      : `orca-input flex min-w-0 cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left ${fieldTextSize} aria-expanded:border-[var(--fg-3)] focus-visible:border-[var(--fg-3)] focus-visible:ring-1 focus-visible:ring-[var(--fg-3)] disabled:cursor-not-allowed disabled:opacity-50 ${className}`;

  const triggerAriaLabel = valueLabel ? `${label}: ${valueLabel}` : label;

  return (
    <>
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-label={triggerAriaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
        title={title ?? label}
        className={triggerClass}
      >
        {triggerContent}
        <ChevronDown
          aria-hidden
          className="h-3 w-3 shrink-0 text-[var(--fg-3)]"
        />
      </button>
      {isOpen &&
        createPortal(
          <div
            ref={menu}
            id={listId}
            role="listbox"
            tabIndex={-1}
            aria-label={label}
            onKeyDown={navigate}
            className="fixed z-[70] overflow-y-auto rounded-[10px] border border-[var(--border-strong)] bg-[var(--popover)] p-1.5 text-[12px] shadow-[var(--shadow-popover)] outline-none"
          >
            {children({ close })}
          </div>,
          document.body
        )}
    </>
  );
}

export interface PickerOptionItemProps {
  selected: boolean;
  label: string;
  title?: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export function PickerOptionItem({
  selected,
  label,
  title,
  icon,
  onSelect,
}: PickerOptionItemProps) {
  return (
    <button
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      title={title}
      onClick={onSelect}
      className="flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-[var(--fg-2)] outline-none transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] focus:bg-[var(--surface-hover)] focus:text-[var(--fg)] aria-selected:font-medium aria-selected:text-[var(--fg)]"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {selected && (
        <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--fg)]" />
      )}
    </button>
  );
}
