import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSessionRecord, Project, ProjectFolder, SshServer } from "@marisa/shared";

export interface Context {
  project: Project | null;
  projects: Project[];
  session: AgentSessionRecord | null;
  sessions: AgentSessionRecord[];
  folders: ProjectFolder[];
  servers: SshServer[];
  folder: ProjectFolder | null;
  openSession: (projectId: string, id: string, messageId?: string) => void;
  createSession: (input: import("@marisa/shared").CreateSessionInput) => Promise<AgentSessionRecord>;
  refresh: () => Promise<void>;
}

export function useQuery<T>(fetchData: () => Promise<T>, key: string, delay = 0, poll = 0) {
  const [data, set] = useState<T>();
  const [error, report] = useState("");
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  const latest = useRef(fetchData);
  latest.current = fetchData;
  const reload = useCallback(async () => {
    const n = ++request.current;
    try {
      const result = await latest.current();
      if (request.current === n) {
        set(result);
        report("");
      }
    } catch (e) {
      if (request.current === n) report(String(e));
    } finally {
      if (request.current === n) setLoading(false);
    }
  }, []);
  useEffect(() => {
    set(undefined);
    setLoading(true);
    report("");
    let id: number,
      active = true;
    const run = async () => {
      await reload();
      if (poll && active) id = window.setTimeout(run, poll);
    };
    id = window.setTimeout(run, delay);
    return () => {
      active = false;
      ++request.current;
      clearTimeout(id);
    };
  }, [key, delay, poll, reload]);
  return { data, error, loading, reload };
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const run = async (fn: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

export function Notice({
  error,
  loading,
  empty,
}: {
  error?: string;
  loading?: boolean;
  empty?: boolean;
}) {
  if (error)
    return (
      <div role="alert" className="wb-error">
        {error}
      </div>
    );
  if (!loading && !empty) return null;
  return (
    <div role="status" className="wb-empty">
      {loading ? "加载中…" : "暂无记录"}
    </div>
  );
}
