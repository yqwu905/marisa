import type { HostCallbackRpcMethods, RuntimeToHostNotifications } from "@marisa/shared";
import type { RpcTransport } from "./rpc-transport.js";

export class HostClient {
  constructor(private transport: RpcTransport) {}

  call<K extends keyof HostCallbackRpcMethods>(method: K, params: HostCallbackRpcMethods[K]["params"], signal?: AbortSignal) {
    return this.transport.request<HostCallbackRpcMethods[K]["result"]>(method, params, signal);
  }

  emit<K extends keyof RuntimeToHostNotifications>(method: K, params: RuntimeToHostNotifications[K]) {
    this.transport.notify(method, params);
  }
}
