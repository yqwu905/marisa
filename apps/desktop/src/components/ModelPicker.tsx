import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronsUpDown } from "lucide-react";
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
}

export function ModelPicker({ models, current, value, defaultLabel, label, onChange, className = "" }: ModelPickerProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const selected = models.find(model => model.fullId === value) ?? current;
  const hidden = !!value && !models.some(model => model.fullId === value);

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
      const width = Math.min(window.innerWidth - 16, Math.max(anchor.width, 270));
      const below = window.innerHeight - anchor.bottom - 12;
      const above = anchor.top - 12;
      const upwards = below < 190 && above > below;
      Object.assign(popup.style, {
        width: `${width}px`,
        maxHeight: `${Math.min(340, Math.max(60, upwards ? above : below))}px`,
        left: `${Math.min(Math.max(8, anchor.left), window.innerWidth - width - 8)}px`,
        top: upwards ? "auto" : `${anchor.bottom + 4}px`,
        bottom: upwards ? `${window.innerHeight - anchor.top + 4}px` : "auto",
      });
    };
    position();
    const first = menu.current.querySelector<HTMLElement>('[aria-selected="true"]')
      ?? menu.current.querySelector<HTMLElement>('[role="option"]');
    first?.focus();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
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
    const choices = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    const index = choices.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: choices.length - 1 }[event.key] ?? 0;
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
        onClick={() => { close(); if (id !== value) onChange(id); }}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-zinc-200 outline-none hover:bg-zinc-800 focus:bg-zinc-800 aria-selected:text-indigo-300"
      >
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {id === value && <Check aria-hidden className="h-3.5 w-3.5 shrink-0" />}
      </button>
    );
  }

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
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
        title={hidden ? `${selected?.name ?? value}（未在设置中开启）` : selected?.fullId ?? label}
        className={`flex min-w-0 items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-left text-zinc-200 outline-none focus:border-indigo-500/60 ${className}`}
      >
        {!!value && <ProviderIcon provider={selected?.provider ?? value.split("/")[0]} />}
        <span className="min-w-0 flex-1 truncate">{value ? selected?.name ?? value : defaultLabel}</span>
        <ChevronsUpDown aria-hidden className="h-3 w-3 shrink-0 text-zinc-500" />
      </button>
      {open && createPortal(
        <div
          ref={menu}
          id={listId}
          role="listbox"
          aria-label={label}
          onKeyDown={navigate}
          className="fixed z-[70] overflow-y-auto rounded-lg border border-zinc-700 bg-[#15151b] p-1.5 text-[12px] shadow-xl"
        >
          {option("", defaultLabel)}
          {Array.from(groupModels(models), ([provider, items]) => (
            <div key={provider} role="group" aria-label={items[0].providerName} className="mt-1 border-t border-zinc-800 pt-1">
              <div aria-hidden className="flex items-center gap-2 px-2 py-1 text-[11px] font-medium text-zinc-400">
                <ProviderIcon provider={provider} />
                <span className="truncate">{items[0].providerName}</span>
              </div>
              {items.map(model => option(model.fullId, model.name))}
            </div>
          ))}
          {models.length === 0 && (
            <p className="px-2 py-1.5 text-zinc-400">在「设置 → 模型与 Provider」开启模型</p>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
