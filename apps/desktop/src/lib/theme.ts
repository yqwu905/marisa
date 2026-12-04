import { useEffect, useState } from "react";
import type { ThemeMode } from "@marisa/shared";

const STORAGE_KEY = "marisa.themeMode";

export function readStoredThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "dark";
}

export function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return "dark";
}

export function applyDocumentTheme(mode: ThemeMode): "dark" | "light" {
  const resolved = resolveTheme(mode);
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", resolved === "dark");
    document.documentElement.dataset.theme = resolved;
  }
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
  return resolved;
}

export function useResolvedTheme(mode: ThemeMode): "dark" | "light" {
  const [resolved, setResolved] = useState<"dark" | "light">(() =>
    applyDocumentTheme(mode)
  );

  useEffect(() => {
    setResolved(applyDocumentTheme(mode));
    if (mode !== "system" || typeof window === "undefined" || !window.matchMedia) {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setResolved(applyDocumentTheme("system"));
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [mode]);

  return resolved;
}
