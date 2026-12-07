import React, { useEffect, useState } from "react";
import { Eye, EyeOff, Loader2, RefreshCw } from "lucide-react";
import { isWebHostRuntime } from "../lib/tauri";
import {
  checkWebAuthStatus,
  getWebAuthSnapshot,
  loginWebHost,
  subscribeWebAuth,
  type WebAuthSnapshot,
} from "../lib/webClient";

const MarisaBrandMark: React.FC = () => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 64 64"
    className="h-9 w-9 shrink-0"
    aria-hidden="true"
  >
    <rect width="64" height="64" rx="14" fill="#0d9488" />
    <text
      x="32"
      y="32"
      dy="0.35em"
      textAnchor="middle"
      fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
      fontSize="32"
      fontWeight="600"
      fill="#ffffff"
    >
      M
    </text>
  </svg>
);

export const WebLoginCard: React.FC<{
  unreachable?: boolean;
  blockedMessage?: string | null;
  onRetry: () => Promise<void>;
  onLogin: (password: string) => Promise<void>;
}> = ({ unreachable = false, blockedMessage = null, onRetry, onLogin }) => {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !password) return;
    setSubmitting(true);
    setError(null);
    try {
      await onLogin(password);
      setPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetry = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onRetry();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full w-full items-center justify-center bg-[var(--bg)] p-4 text-[var(--fg)]">
      <div className="w-full max-w-[340px] rounded-[12px] border border-[var(--border-card)] bg-[var(--surface)] p-6 shadow-[var(--shadow-card)]">
        <div className="mb-5 flex items-center gap-3">
          <MarisaBrandMark />
          <h1 className="text-[17px] font-semibold tracking-tight text-[var(--fg)]">
            Marisa
          </h1>
        </div>

        {unreachable || blockedMessage ? (
          <div className="space-y-4">
            <div className="text-[13px] text-[var(--fg-2)]">
              {blockedMessage ?? "连接已断开"}
            </div>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleRetry()}
              className="orca-btn-primary h-9 w-full justify-center text-[13px]"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              重新连接
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
            <div className="relative">
              <input
                type={showPassword ? "text" : "password"}
                data-context-private
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="密码"
                aria-label="密码"
                autoComplete="current-password"
                autoFocus
                disabled={submitting}
                className="orca-input h-9 w-full pl-3 pr-9 text-[13px]"
              />
              <button
                type="button"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--fg-3)] transition hover:text-[var(--fg)]"
              >
                {showPassword ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            {error && (
              <div role="alert" className="text-[12px] text-[var(--danger)]">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || !password}
              className="orca-btn-primary h-9 w-full justify-center text-[13px]"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : null}
              登录
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export const WebRuntimeGate: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const webHost = isWebHostRuntime();
  const [auth, setAuth] = useState<WebAuthSnapshot>(() => getWebAuthSnapshot());

  useEffect(() => {
    if (!webHost) return;
    const unsub = subscribeWebAuth(setAuth);
    void checkWebAuthStatus();
    return unsub;
  }, [webHost]);

  if (!webHost) {
    return <>{children}</>;
  }

  if (auth.state === "checking") {
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--bg)] text-[var(--fg-3)]">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  if (auth.state === "unauthenticated") {
    const unreachable = auth.reason === "unreachable";
    const blockedMessage =
      auth.reason && auth.reason !== "unreachable" ? auth.reason : null;
    return (
      <WebLoginCard
        unreachable={unreachable}
        blockedMessage={blockedMessage}
        onRetry={async () => {
          await checkWebAuthStatus();
        }}
        onLogin={async (pwd) => {
          await loginWebHost(pwd);
        }}
      />
    );
  }

  return <>{children}</>;
};
