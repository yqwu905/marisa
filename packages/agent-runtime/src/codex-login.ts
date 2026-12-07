import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CodexLoginRequest, CodexLoginStatus } from "@marisa/shared";
import { RpcError } from "./rpc-transport.js";

const cancelled = { status: "cancelled" } as const;

function loginFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "OpenAI Codex token exchange network error") return "无法连接 OpenAI，请检查网络后重试";
  if (message.startsWith("OpenAI Codex token exchange failed")) {
    if (message.endsWith(": unsupported_country_region_territory")) return "OpenAI 不支持当前网络所在地区";
    if (/\(401\)|: (token_expired|invalid_grant)$/.test(message)) return "ChatGPT 授权码失效，请重新登录";
    const status = message.match(/\((\d{3})\)/)?.[1];
    if (status) return `ChatGPT 令牌交换失败（HTTP ${status}）`;
  }
  if (message === "State mismatch") return "回调地址与本次登录不匹配";
  return "ChatGPT 授权失败，请重试";
}

interface Login {
  id: string;
  controller: AbortController;
  state: CodexLoginStatus;
  reply?: (value: string) => void;
  settled?: Promise<void>;
}

export class CodexLogin {
  private login?: Login;
  private readonly cancelledIds = new Set<string>();

  constructor(private runtime: () => Promise<ModelRuntime>) {}

  get active() {
    return this.login?.settled !== undefined;
  }

  async handle(request: CodexLoginRequest): Promise<CodexLoginStatus> {
    const { action, id } = request;
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) {
      throw new RpcError(-32602, "Invalid sign-in ID");
    }
    if (action === "cancel") {
      // A cancellation from an unmounted window can arrive before its start request.
      this.cancelledIds.add(id);
      if (this.cancelledIds.size > 32) this.cancelledIds.delete(this.cancelledIds.values().next().value!);
      if (this.login?.id === id) this.login.controller.abort();
      return cancelled;
    }
    if (action === "start" && this.login?.id !== id) {
      if (this.cancelledIds.has(id)) return cancelled;
      if (this.login?.controller.signal.aborted) {
        await this.login.settled;
        if (this.cancelledIds.has(id)) return cancelled;
      }
      if (this.active) throw new RpcError(-32000, "Another ChatGPT sign-in is in progress");
      const login: Login = {
        id, controller: new AbortController(), state: { status: "pending", acceptsCode: false },
      };
      this.login = login;
      login.settled = this.run(login).finally(() => { login.settled = undefined; });
    }
    const login = this.login;
    if (login?.id !== id) return cancelled;
    if (action === "submit") {
      const input = typeof request.input === "string" ? request.input.trim() : "";
      if (!login.reply || !input || input.length > 8192 || login.controller.signal.aborted) {
        throw new RpcError(-32602, "No authorization code is expected or the input is invalid");
      }
      login.reply(input);
    }
    return login.state;
  }

  async shutdown() {
    this.login?.controller.abort();
    await this.login?.settled;
  }

  private async run(login: Login) {
    const { controller } = login;
    const timeout = AbortSignal.timeout(10 * 60 * 1000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    try {
      const runtime = await this.runtime();
      signal.throwIfAborted();
      await runtime.login("openai-codex", "oauth", {
        signal,
        notify: event => {
          if (event.type === "auth_url" && login.state.status === "pending") {
            login.state = { ...login.state, url: event.url };
          }
        },
        prompt: async prompt => {
          if (prompt.type === "select" && prompt.options.some(option => option.id === "browser")) return "browser";
          if (prompt.type !== "manual_code") throw new Error("Unsupported ChatGPT login prompt");
          const waiting = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
          waiting.throwIfAborted();
          return new Promise<string>((resolve, reject) => {
            const finish = () => {
              login.reply = undefined;
              if (login.state.status === "pending") login.state = { ...login.state, acceptsCode: false };
              waiting.removeEventListener("abort", abort);
            };
            const abort = () => { finish(); reject(waiting.reason); };
            login.reply = input => { finish(); resolve(input); };
            if (login.state.status === "pending") login.state = { ...login.state, acceptsCode: true };
            waiting.addEventListener("abort", abort, { once: true });
          });
        },
      }, { agentName: "Marisa" });
      login.state = { status: "complete" };
    } catch (error) {
      login.state = controller.signal.aborted ? cancelled : {
        status: "failed",
        message: timeout.aborted ? "登录超时" : loginFailure(error),
      };
    }
  }
}
