import { invoke } from "@tauri-apps/api/core";
import type { MouseEvent as ReactMouseEvent } from "react";
import { copyText } from "./browserCompat";
import { isTauriRuntime } from "./tauri";

export interface ContextMenuItem {
  label: string;
  run: () => void;
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
}

export const contextControlSelector = [
  "button", "input", "textarea:not(.xterm-helper-textarea)", "select", "a[href]", "label", "summary",
  '[role="button"]', '[role="switch"]', '[role="tab"]', '[role="option"]',
].join(",");

const contextualItems = new WeakMap<Event, {
  target: HTMLElement;
  items: ContextMenuItem[];
}>();

export function offerContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  items: ContextMenuItem[],
  owner = event.currentTarget
) {
  const native = event.nativeEvent;
  if (contextualItems.has(native) || !(event.target instanceof Element)) return;
  const control = event.target.closest(contextControlSelector);
  if (control && control !== event.currentTarget && event.currentTarget.contains(control)) {
    return;
  }
  contextualItems.set(native, { target: owner, items });
}

export function getOfferedContextMenu(event: Event) {
  return contextualItems.get(event);
}

export function copyMenuItem(label: string, value: string): ContextMenuItem {
  return { label, run: () => void copyText(value) };
}

export function getSelectionMenuItem(target: Element) {
  if (target.closest("input, textarea, [data-context-private]")) return undefined;
  const selection = window.getSelection();
  const value = selection?.toString();
  return value && selection?.containsNode(target, true)
    ? copyMenuItem("复制所选文字", value)
    : undefined;
}

export function canReadClipboard(): boolean {
  return isTauriRuntime() || typeof navigator.clipboard?.readText === "function";
}

export async function readClipboardText(): Promise<string | null> {
  try {
    if (isTauriRuntime()) {
      return await invoke<string>("plugin:clipboard-manager|read_text");
    }
    return (await navigator.clipboard?.readText()) ?? null;
  } catch {
    return null;
  }
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

export function preservesContextFocus(target: Element, focused: Element | null) {
  const control = target.closest(contextControlSelector);
  const field = control instanceof HTMLLabelElement ? control.control : control;
  const textSelector = "textarea, input:not([type=checkbox]):not([type=radio])";
  return Boolean(
    field?.matches(textSelector) ||
    target.closest(".xterm, [data-context-keep-focus]") ||
    (focused?.matches(textSelector) && target.closest('[role="listbox"]'))
  );
}

function isDisabled(control: Element) {
  return control.matches(":disabled") || Boolean(control.closest('[aria-disabled="true"]'));
}

function updateValue(field: TextField | HTMLSelectElement, value: string) {
  const prototype = Object.getPrototypeOf(field);
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", {
    bubbles: true,
  }));
}

async function pasteIntoField(field: TextField) {
  field.focus({ preventScroll: true });
  const value = field.value;
  const start = field.selectionStart;
  const end = field.selectionEnd;
  const text = await readClipboardText();
  if (
    !text || !field.isConnected || document.activeElement !== field ||
    field.disabled || field.readOnly || field.value !== value ||
    field.selectionStart !== start || field.selectionEnd !== end
  ) return;

  if (document.execCommand("insertText", false, text)) return;
  if (start === null || end === null) {
    updateValue(field, text);
  } else {
    const inserted = field.maxLength < 0
      ? text
      : text.slice(0, Math.max(0, field.maxLength - value.length + end - start));
    updateValue(field, value.slice(0, start) + inserted + value.slice(end));
    field.setSelectionRange(start + inserted.length, start + inserted.length);
  }
}

function fieldMenu(field: TextField): ContextMenuItem[] {
  if (isDisabled(field)) return [];
  const editable = !field.readOnly;
  const secret = field.type === "password" || field.hasAttribute("data-context-private");
  const date = field.type === "date";
  const start = field.selectionStart;
  const end = field.selectionEnd;
  const selection = start === null || end === null ? field.value : field.value.slice(start, end);
  const items: ContextMenuItem[] = [];

  if (date && editable && field instanceof HTMLInputElement && field.showPicker) {
    items.push({ label: "选择日期", run: () => field.showPicker() });
  }
  if (!date && editable && !secret && start !== null) {
    items.push({
      label: "剪切",
      disabled: !selection,
      run: () => {
        field.focus({ preventScroll: true });
        document.execCommand("cut");
      },
    });
  }
  if (!secret) {
    items.push({
      label: start === null ? "复制值" : "复制",
      disabled: !selection,
      run: () => {
        field.focus({ preventScroll: true });
        if (start === null || !document.execCommand("copy")) void copyText(selection);
      },
    });
  }
  if (!date && editable) {
    items.push({
      label: "粘贴",
      disabled: !canReadClipboard(),
      run: () => void pasteIntoField(field),
    });
  }
  if (!date) {
    items.push({
      label: "全选",
      disabled: !field.value,
      run: () => {
        field.focus({ preventScroll: true });
        field.select();
      },
    });
  } else if (editable) {
    items.push({ label: "清空日期", disabled: !field.value, run: () => updateValue(field, "") });
  }
  return items;
}

export function getControlContextMenu(target: Element): ContextMenuItem[] {
  const control = target.closest(contextControlSelector);
  if (!(control instanceof HTMLElement) || isDisabled(control)) return [];
  if (control instanceof HTMLLabelElement && control.control) {
    return getControlContextMenu(control.control);
  }

  if (control instanceof HTMLSelectElement) {
    if (control.multiple) {
      return [{ label: "聚焦选项", run: () => control.focus() }];
    }
    const values = new Set<string>();
    return Array.from(control.options).flatMap((option) => {
      if (option.hidden || values.has(option.value)) return [];
      values.add(option.value);
      return [{
        label: option.label,
        checked: option.selected,
        disabled: isDisabled(option),
        run: () => {
          if (!isDisabled(control) && control.value !== option.value) {
            updateValue(control, option.value);
          }
        },
      }];
    });
  }

  if (control instanceof HTMLInputElement) {
    if (control.type === "checkbox" || control.type === "radio") {
      const label = control.type === "radio" || !control.checked ? "选择" : "取消选择";
      return [{ label, run: () => control.click() }];
    }
    return fieldMenu(control);
  }
  if (control instanceof HTMLTextAreaElement) return fieldMenu(control);

  const activate = () => {
    if (!isDisabled(control)) control.click();
  };
  if (control instanceof HTMLAnchorElement) {
    return [{ label: "打开链接", run: activate }, copyMenuItem("复制链接", control.href)];
  }
  const role = control.getAttribute("role");
  const expanded = control.getAttribute("aria-expanded");
  let label = control.getAttribute("aria-label") ??
    (control.title || control.textContent?.trim().replace(/\s+/g, " ") || "执行");
  if (role === "switch") {
    label = control.getAttribute("aria-checked") === "true" ? "关闭" : "开启";
  } else if (control.getAttribute("aria-haspopup") === "listbox") {
    label = expanded === "true" ? "收起选项" : "选择选项";
  } else if (expanded !== null) {
    label = expanded === "true" ? "折叠" : "展开";
  }
  return [{ label, run: activate }];
}

export function positionContextMenu(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number
) {
  const margin = 6;
  function fit(anchor: number, size: number, viewport: number) {
    const end = viewport - margin;
    const start = anchor + size > end ? anchor - size : anchor;
    return Math.max(margin, Math.min(start, end - size));
  }
  return { left: fit(x, width, viewportWidth), top: fit(y, height, viewportHeight) };
}
