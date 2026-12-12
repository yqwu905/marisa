import { useEffect, useState } from "react";

const STORAGE_KEY = "marisa.sidebar.collapsedGroups";

function readCollapsedGroups(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(saved)) {
      return new Set(saved.filter((key): key is string => typeof key === "string"));
    }
  } catch {
    // Keep disclosure controls usable without local storage.
  }
  return new Set();
}

export function useSidebarDisclosure(query: string) {
  const [collapsed, setCollapsed] = useState(readCollapsedGroups);
  const [searchCollapsed, setSearchCollapsed] = useState(() => new Set<string>());

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...collapsed]));
    } catch {
      // In-memory state still applies.
    }
  }, [collapsed]);

  const groups = query ? searchCollapsed : collapsed;

  function toggle(key: string) {
    const setGroups = query ? setSearchCollapsed : setCollapsed;
    setGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return { collapsed: groups, toggle, resetSearch: () => setSearchCollapsed(new Set()) };
}
