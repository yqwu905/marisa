import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { groupModels, type ModelOption } from "../lib/modelOptions";
import { ProviderIcon } from "./ProviderIcon";

interface ModelPickerProps {
  models: ModelOption[];
  current?: ModelOption;
  value: string;
  defaultLabel: string;
  label: string;
  onChange: (value: string) => void;
  className?: string;
  variant?: "field" | "composer";
}

export function ModelPicker({
  models,
  current,
  value,
  defaultLabel,
  label,
  onChange,
  className = "",
  variant = "field",
}: ModelPickerProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const selected = models.find((model) => model.fullId === value) ?? current;
  const hidden = !!value && !models.some((model) => model.fullId === value);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const position = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const popup = menu.current;
      if (!anchor || !popup) return;
      const width = Math.min(window.innerWidth - 16, Math.max(anchor.width, 260));
      const below = window.innerHeight - anchor.bottom - 12;
      const above = anchor.top - 12;
      const upwards = variant === "composer" ? above > 140 : below < 190 && above > below;
      Object.assign(popup.style, {
        width: `${width}px`,
        maxHeight: `${Math.min(340, Math.max(80, upwards ? above : below))}px`,
        left: `${Math.min(Math.max(8, anchor.left), window.innerWidth - width - 8)}px`,
        top: upwards ? "auto" : `${anchor.bottom + 4}px`,
        bottom: upwards ? `${window.innerHeight - anchor.top + 4}px` : "auto",
      });
    };
    position();
    const first =
      menu.current.querySelector<HTMLElement>('[aria-selected="true"]') ??
      menu.current.querySelector<HTMLElement>('[role="option"]');
    first?.focus();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [open, variant]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const choices = Array.from(
      menu.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []
    );
    const index = choices.indexOf(document.activeElement as HTMLElement);
    const next =
      { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: choices.length - 1 }[
        event.key
      ] ?? 0;
    choices[Math.max(0, Math.min(choices.length - 1, next))]?.focus();
  }

  function option(id: string, name: string) {
    return (
      <button
        type="button"
        role="option"
        key={id}
        tabIndex={-1}
        aria-selected={id === value}
        title={id || undefined}
        onClick={() => {
          close();
          if (id !== value) onChange(id);
        }}
        className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-[var(--fg-2)] outline-none transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] focus:bg-[var(--surface-hover)] focus:text-[var(--fg)] aria-selected:font-medium aria-selected:text-[var(--fg)]"
      >
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {id === value && <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--fg)]" />}
      </button>
    );
  }

  const triggerClass =
    variant === "composer"
      ? `flex min-w-0 items-center gap-1.5 rounded-[7px] px-2 py-1 text-left text-[12px] font-medium text-[var(--fg-2)] outline-none transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)] ${className}`
      : `orca-input flex min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left text-[12.5px] ${className}`;

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
        title={hidden ? selected?.name ?? value : selected?.fullId ?? label}
        className={triggerClass}
      >
        {!!value && <ProviderIcon provider={selected?.provider ?? value.split("/")[0]} />}
        <span className="min-w-0 flex-1 truncate">
          {value ? selected?.name ?? value : defaultLabel}
        </span>
        <ChevronDown aria-hidden className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            id={listId}
            role="listbox"
            aria-label={label}
            onKeyDown={navigate}
            className="fixed z-[70] overflow-y-auto rounded-[10px] border border-[var(--border-strong)] bg-[var(--popover)] p-1.5 text-[12px] shadow-[var(--shadow-popover)]"
          >
            {option("", defaultLabel)}
            {Array.from(groupModels(models), ([provider, items]) => (
              <div
                key={provider}
                role="group"
                aria-label={items[0].providerName}
                className="mt-1 border-t border-[var(--border)] pt-1"
              >
                <div
                  aria-hidden
                  className="flex items-center gap-2 px-2 py-1 text-[11px] font-medium text-[var(--fg-3)]"
                >
                  <ProviderIcon provider={provider} />
                  <span className="truncate">{items[0].providerName}</span>
                </div>
                {items.map((model) => option(model.fullId, model.name))}
              </div>
            ))}
            {models.length === 0 && (
              <p className="px-2 py-1.5 text-[var(--fg-3)]">暂无可用模型</p>
            )}
          </div>,
          document.body
        )}
    </>
  );
}
