import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import {
  contextControlSelector,
  getControlContextMenu,
  getOfferedContextMenu,
  getSelectionMenuItem,
  positionContextMenu,
  preservesContextFocus,
  type ContextMenuItem,
} from "../lib/contextMenu";
import { getNextOptionIndex } from "../lib/picker";

interface OpenMenu {
  x: number;
  y: number;
  target: Element;
  focusToRestore: HTMLElement | null;
  keepFocus: boolean;
  items: ContextMenuItem[];
}

export function ControlContextMenu() {
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(-1);
  const id = useId();

  useEffect(() => {
    function open(event: MouseEvent) {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      event.preventDefault();
      const target = event.target;
      if (popup.current?.contains(target)) return;
      const control = target.closest(contextControlSelector);
      const selected = getSelectionMenuItem(target);
      const offered = getOfferedContextMenu(event);
      const source = offered?.target ?? control ?? target;
      const actions = offered?.items ?? getControlContextMenu(target);
      const items = selected ? [selected, ...actions] : actions;
      const anchor = (control ?? source).getBoundingClientRect();
      const keyboard = event.clientX === 0 && event.clientY === 0 && event.button === 0;
      const focused = document.activeElement;
      const focusToRestore = popup.current?.contains(focused)
        ? (control instanceof HTMLElement ? control : null)
        : focused instanceof HTMLElement ? focused : null;
      setActive(items.findIndex((item) => !item.disabled));
      setMenu(items.length ? {
        target: source,
        x: keyboard ? anchor.left : event.clientX,
        y: keyboard ? anchor.bottom : event.clientY,
        focusToRestore,
        keepFocus: preservesContextFocus(target, focused),
        items,
      } : null);
    }

    function openFromKeyboard(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      const focused = document.activeElement;
      if (!focused || popup.current?.contains(focused)) return;
      event.preventDefault();
      focused.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    }

    document.addEventListener("contextmenu", open);
    document.addEventListener("keydown", openFromKeyboard);
    return () => {
      document.removeEventListener("contextmenu", open);
      document.removeEventListener("keydown", openFromKeyboard);
    };
  }, []);

  useLayoutEffect(() => {
    const element = popup.current;
    if (!menu || !element) return;
    const { width, height } = element.getBoundingClientRect();
    const { left, top } = positionContextMenu(
      menu.x, menu.y, width, height, window.innerWidth, window.innerHeight
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    if (!menu.keepFocus) element.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    const container = popup.current;
    const item = document.getElementById(`${id}-${active}`);
    if (!container || !item) return;
    const bounds = container.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < bounds.top) container.scrollTop -= bounds.top - row.top;
    if (row.bottom > bounds.bottom) container.scrollTop += row.bottom - bounds.bottom;
  }, [active, id, menu]);

  function close(restoreFocus: boolean) {
    setMenu(null);
    if (restoreFocus && popup.current?.contains(document.activeElement)) {
      menu?.focusToRestore?.focus({ preventScroll: true });
    }
  }

  function activate(item: ContextMenuItem) {
    if (item.disabled) return;
    close(true);
    if (menu?.target.isConnected) item.run();
  }

  useEffect(() => {
    if (!menu) return;
    function dismissOutside(event: Event) {
      if (!(event.target instanceof Node) || !popup.current?.contains(event.target)) {
        close(event.type === "wheel");
      }
    }

    function keydown(event: KeyboardEvent) {
      if (event.isComposing || !menu) return;
      if (event.key === "Tab") {
        close(true);
        return;
      }

      const indices = menu.items.flatMap((item, index) => item.disabled ? [] : [index]);
      const next = getNextOptionIndex(event.key, indices.indexOf(active), indices.length);
      const activateCurrent = event.key === "Enter" || event.key === " ";
      if (next === null && event.key !== "Escape" && !activateCurrent) return;

      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") close(true);
      else if (next !== null) setActive(indices[next]);
      else if (active >= 0) activate(menu.items[active]);
    }

    const dismiss = () => close(true);
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("wheel", dismissOutside, { capture: true, passive: true });
    document.addEventListener("keydown", keydown, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("wheel", dismissOutside, true);
      document.removeEventListener("keydown", keydown, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [menu, active]);

  if (!menu) return null;
  return createPortal(
    <div
      ref={popup}
      role="menu"
      aria-label="操作菜单"
      aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
      tabIndex={-1}
      className="control-context-menu"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {menu.items.map((item, index) => (
        <button
          key={index}
          id={`${id}-${index}`}
          type="button"
          role={item.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={item.checked}
          disabled={item.disabled}
          tabIndex={-1}
          className="control-context-item"
          data-active={index === active || undefined}
          data-danger={item.danger || undefined}
          onPointerEnter={() => { if (!item.disabled) setActive(index); }}
          onClick={() => activate(item)}
        >
          {item.label}
          {item.checked && <Check aria-hidden className="h-3.5 w-3.5 shrink-0" />}
        </button>
      ))}
    </div>,
    document.body
  );
}
