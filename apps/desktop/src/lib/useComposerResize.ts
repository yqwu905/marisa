import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type RefObject,
} from "react";

const MIN_HEIGHT = 32;

export function useComposerResize(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  messagesRef: RefObject<HTMLDivElement | null>
) {
  const textareaId = useId();
  const drag = useRef<{
    pointerId: number;
    startY: number;
    height: number;
  } | null>(null);
  const [preferredHeight, setPreferredHeight] = useState<number>();
  const [defaultHeight, setDefaultHeight] = useState<number>();
  const [maxHeight, setMaxHeight] = useState<number>();
  const auto = preferredHeight === undefined;

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const messages = messagesRef.current;
    if (!textarea || !messages) return;

    const measure = () => {
      const inputHeight = textarea.getBoundingClientRect().height;
      if (!inputHeight) return;
      if (auto) setDefaultHeight(Math.round(inputHeight));
      // Dragging trades space between these two elements. Reserve half for messages.
      const available = inputHeight + messages.getBoundingClientRect().height;
      setMaxHeight(Math.max(MIN_HEIGHT, Math.floor(available / 2)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(textarea);
    observer.observe(messages);
    return () => observer.disconnect();
  }, [textareaRef, messagesRef, auto]);

  const height = auto ? undefined : Math.min(preferredHeight, maxHeight ?? preferredHeight);
  const resize = (next: number) => {
    if (maxHeight === undefined) return;
    setPreferredHeight(Math.max(MIN_HEIGHT, Math.min(maxHeight, Math.round(next))));
  };

  const handleProps: HTMLAttributes<HTMLDivElement> = {
    role: "separator",
    "aria-label": "调整输入框高度",
    "aria-orientation": "horizontal",
    "aria-controls": textareaId,
    "aria-valuemin": MIN_HEIGHT,
    "aria-valuemax": maxHeight,
    "aria-valuenow": height ?? defaultHeight,
    tabIndex: 0,
    onMouseDown: (event) => event.preventDefault(),
    onPointerDown(event) {
      const textarea = textareaRef.current;
      if (!textarea || !event.isPrimary || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        height: textarea.offsetHeight,
      };
    },
    onPointerMove(event) {
      const start = drag.current;
      if (start?.pointerId === event.pointerId) {
        resize(start.height + start.startY - event.clientY);
      }
    },
    onLostPointerCapture(event) {
      if (drag.current?.pointerId === event.pointerId) drag.current = null;
    },
    onDoubleClick: () => setPreferredHeight(undefined),
    onKeyDown(event) {
      const textarea = textareaRef.current;
      if (!textarea || maxHeight === undefined) return;
      const step = event.shiftKey ? 48 : 16;
      if (event.key === "ArrowUp") resize(textarea.offsetHeight + step);
      else if (event.key === "ArrowDown") resize(textarea.offsetHeight - step);
      else if (event.key === "Home") resize(MIN_HEIGHT);
      else if (event.key === "End") resize(maxHeight);
      else if (event.key === "Enter") setPreferredHeight(undefined);
      else return;
      event.preventDefault();
    },
  };

  return {
    textareaId,
    textareaStyle: { height, minHeight: MIN_HEIGHT, maxHeight },
    handleProps,
  };
}
