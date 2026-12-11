import type {
  McpExposure,
  McpProtocolVersion,
  McpServerEntryConfig,
  McpTransportType,
  ManagedSkillItem,
  SaveMcpServerInput,
  SkillSourceKind,
} from "@marisa/shared";

export interface KeyValueRow {
  id: string;
  key: string;
  value: string;
}

export interface ArgRow {
  id: string;
  value: string;
}

export interface McpServerDraft {
  originalName: string | null;
  originalUrl: string | null;
  originalHeaders: Record<string, string>;
  allowCrossOriginHeaders: boolean;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  exposure: McpExposure;
  description: string;
  timeout: string;
  protocol: McpProtocolVersion;
  command: string;
  args: ArgRow[];
  cwd: string;
  env: KeyValueRow[];
  url: string;
  headers: KeyValueRow[];
  hasOAuth: boolean;
  authProvider: string | null;
  toolExposureCount: number;
}

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

export function skillSourceLabel(source: SkillSourceKind): string {
  switch (source) {
    case "plugin":
      return "插件";
    case "marisa":
      return "Marisa";
    case "pi":
      return "Pi";
    case "agents":
      return "Agents";
    case "claude":
      return "Claude";
    case "pi_settings":
      return "Pi 配置";
    case "custom":
      return "自定义";
  }
}

export function mcpExposureLabel(exposure: McpExposure): string {
  switch (exposure) {
    case "direct":
      return "直接暴露";
    case "deferred":
      return "按需搜索";
    case "codemode":
      return "Codemode";
    case "hidden":
      return "隐藏";
  }
}

export function validateSkillName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "请输入 Skill 名称";
  if (name.length > 64) return "名称不能超过 64 个字符";
  if (!SKILL_NAME_RE.test(name)) {
    return "名称仅支持小写字母、数字和单个连字符";
  }
  return null;
}

export function filterSkills(
  skills: ManagedSkillItem[],
  query: string,
  sourceFilter: "all" | SkillSourceKind
): ManagedSkillItem[] {
  const q = query.trim().toLowerCase();
  return skills.filter((item) => {
    if (sourceFilter !== "all" && item.source !== sourceFilter) {
      return false;
    }
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.filePath.toLowerCase().includes(q)
    );
  });
}

let draftRowSeq = 0;
export function nextDraftRowId(prefix = "row"): string {
  draftRowSeq += 1;
  return `${prefix}-${draftRowSeq}`;
}

export function recordToKeyValueRows(
  record?: Record<string, string> | null
): KeyValueRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({
    id: nextDraftRowId("kv"),
    key,
    value,
  }));
}

export function keyValueRowsToRecord(
  rows: KeyValueRow[],
  options?: { rejectEqualsInKey?: boolean; label?: string }
): { record: Record<string, string>; error: string | null } {
  const label = options?.label ?? "键值";
  const record: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (!key) {
      return { record: {}, error: `${label}名称不能为空` };
    }
    if (options?.rejectEqualsInKey && key.includes("=")) {
      return { record: {}, error: `${label}名称不能包含 =` };
    }
    if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(row.value)) {
      return { record: {}, error: `${label}不能包含换行符` };
    }
    if (Object.hasOwn(record, key)) {
      return { record: {}, error: `${label}名称重复: ${key}` };
    }
    record[key] = row.value;
  }
  return { record, error: null };
}

export function createEmptyMcpServerDraft(): McpServerDraft {
  return {
    originalName: null,
    originalUrl: null,
    originalHeaders: {},
    allowCrossOriginHeaders: false,
    name: "",
    transport: "stdio",
    enabled: true,
    exposure: "direct",
    description: "",
    timeout: "60",
    protocol: "auto",
    command: "",
    args: [],
    cwd: "",
    env: [],
    url: "",
    headers: [],
    hasOAuth: false,
    authProvider: null,
    toolExposureCount: 0,
  };
}

export function mcpServerToDraft(server: McpServerEntryConfig): McpServerDraft {
  return {
    originalName: server.name,
    originalUrl: server.transport === "http" ? server.url ?? null : null,
    originalHeaders: server.transport === "http" ? { ...(server.headers ?? {}) } : {},
    allowCrossOriginHeaders: false,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    exposure: server.exposure,
    description: server.description ?? "",
    timeout: server.timeout != null ? String(server.timeout) : "60",
    protocol: server.protocol ?? "auto",
    command: server.command ?? "",
    args: (server.args ?? []).map((value) => ({
      id: nextDraftRowId("arg"),
      value,
    })),
    cwd: server.cwd ?? "",
    env: recordToKeyValueRows(server.env),
    url: server.url ?? "",
    headers: recordToKeyValueRows(server.headers),
    hasOAuth: Boolean(server.hasOAuth),
    authProvider: server.authProvider ?? null,
    toolExposureCount: server.toolExposureCount ?? 0,
  };
}

export function getHttpOrigin(rawUrl?: string | null): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function hasInheritedHeadersAcrossOrigin(draft: McpServerDraft): boolean {
  if (!draft.originalName || draft.transport !== "http") return false;
  const prevOrigin = getHttpOrigin(draft.originalUrl);
  const nextOrigin = getHttpOrigin(draft.url);
  if (!prevOrigin || !nextOrigin || prevOrigin === nextOrigin) return false;
  const prevEntries = Object.entries(draft.originalHeaders);
  if (prevEntries.length === 0) return false;
  return draft.headers.some((row) => {
    const key = row.key.trim().toLowerCase();
    if (!key) return false;
    return prevEntries.some(
      ([origKey, origVal]) =>
        origKey.trim().toLowerCase() === key && origVal.trim() === row.value.trim()
    );
  });
}

export function hasJsonCrossOriginInheritedHeaders(
  jsonText: string,
  existingServers: McpServerEntryConfig[]
): boolean {
  const trimmed = jsonText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const root = parsed as Record<string, unknown>;
  const map = "mcpServers" in root ? root.mcpServers : root;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    return false;
  }
  const byName = new Map(existingServers.map((s) => [s.name, s]));
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    const existing = byName.get(name);
    if (!existing || existing.transport !== "http" || !existing.url) {
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.url !== "string") continue;
    const prevOrigin = getHttpOrigin(existing.url);
    const nextOrigin = getHttpOrigin(obj.url);
    if (!prevOrigin || !nextOrigin || prevOrigin === nextOrigin) continue;

    if (
      existing.authProvider &&
      obj.auth &&
      typeof obj.auth === "object" &&
      !Array.isArray(obj.auth) &&
      typeof (obj.auth as Record<string, unknown>).provider === "string" &&
      String((obj.auth as Record<string, unknown>).provider).trim() ===
        existing.authProvider.trim()
    ) {
      return true;
    }

    if (
      !existing.headers ||
      !obj.headers ||
      typeof obj.headers !== "object" ||
      Array.isArray(obj.headers)
    ) {
      continue;
    }
    const prevEntries = Object.entries(existing.headers);
    if (prevEntries.length === 0) continue;
    const carries = Object.entries(obj.headers as Record<string, unknown>).some(
      ([key, val]) =>
        typeof val === "string" &&
        prevEntries.some(
          ([origKey, origVal]) =>
            origKey.trim().toLowerCase() === key.trim().toLowerCase() &&
            origVal.trim() === val.trim()
        )
    );
    if (carries) return true;
  }
  return false;
}

export function normalizeMcpNamespace(name: string): string {
  return name.replace(/-/g, "_");
}

export function buildSaveMcpServerInput(
  draft: McpServerDraft,
  existingNames: string[] = []
): { input: SaveMcpServerInput | null; error: string | null } {
  const name = draft.name.trim();
  if (!name) {
    return { input: null, error: "请输入服务器名称" };
  }
  if (name.length > 128 || !MCP_SERVER_NAME_RE.test(name)) {
    return { input: null, error: "名称仅支持字母、数字、下划线和连字符" };
  }
  const ns = normalizeMcpNamespace(name);
  const conflict = existingNames.find(
    (other) => other !== draft.originalName && normalizeMcpNamespace(other) === ns
  );
  if (conflict) {
    return { input: null, error: `名称与 ${conflict} 冲突` };
  }

  let timeout: number | null = null;
  const trimmedTimeout = draft.timeout.trim();
  if (trimmedTimeout) {
    const parsed = Number(trimmedTimeout);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 3600) {
      return { input: null, error: "超时需在 1–3600 秒之间" };
    }
    timeout = parsed;
  }

  const description = draft.description.trim() || null;
  const protocol: McpProtocolVersion = draft.protocol;

  if (draft.transport === "stdio") {
    const command = draft.command.trim();
    if (!command) {
      return { input: null, error: "请输入启动命令" };
    }
    const { record: env, error: envError } = keyValueRowsToRecord(draft.env, {
      rejectEqualsInKey: true,
      label: "环境变量",
    });
    if (envError) {
      return { input: null, error: envError };
    }
    const args = draft.args.map((row) => row.value);
    return {
      input: {
        originalName: draft.originalName,
        name,
        transport: "stdio",
        enabled: draft.enabled,
        exposure: draft.exposure,
        description,
        timeout,
        protocol,
        command,
        args,
        cwd: draft.cwd.trim() || null,
        env,
      },
      error: null,
    };
  }

  const url = draft.url.trim();
  if (!url) {
    return { input: null, error: "请输入服务器 URL" };
  }
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { input: null, error: "URL 必须以 http:// 或 https:// 开头" };
    }
  } catch {
    return { input: null, error: "请输入有效的 URL" };
  }
  const { record: headers, error: headersError } = keyValueRowsToRecord(
    draft.headers,
    { label: "请求 Header" }
  );
  if (headersError) {
    return { input: null, error: headersError };
  }
  if (hasInheritedHeadersAcrossOrigin(draft) && !draft.allowCrossOriginHeaders) {
    return { input: null, error: "地址源已变更，请清除或确认沿用原请求头" };
  }
  return {
    input: {
      originalName: draft.originalName,
      name,
      transport: "http",
      enabled: draft.enabled,
      exposure: draft.exposure,
      description,
      timeout,
      protocol,
      url,
      headers,
      ...(draft.allowCrossOriginHeaders ? { allowCrossOriginHeaders: true } : {}),
    },
    error: null,
  };
}

export function filterMcpServers(
  servers: McpServerEntryConfig[],
  query: string
): McpServerEntryConfig[] {
  const q = query.trim().toLowerCase();
  if (!q) return servers;
  return servers.filter((srv) => {
    const endpoint =
      srv.transport === "http"
        ? srv.url ?? ""
        : [srv.command ?? "", ...(srv.args ?? [])].join(" ");
    return (
      srv.name.toLowerCase().includes(q) ||
      endpoint.toLowerCase().includes(q) ||
      (srv.description ?? "").toLowerCase().includes(q)
    );
  });
}

export function formatMcpEndpoint(server: McpServerEntryConfig): string {
  if (server.transport === "http") {
    return server.url ?? "";
  }
  return [
    server.command ?? "",
    ...(server.args ?? []).map((arg) => (arg === "" ? '""' : arg)),
  ]
    .filter(Boolean)
    .join(" ");
}

export function shouldSyncSkillsPathsDraft(
  panelKind: "empty" | "new" | "detail" | "paths",
  pathsDirty: boolean
): boolean {
  return !pathsDirty && panelKind !== "paths";
}

export function reconcileSkillSaveCompletion(params: {
  originSkillId: string;
  originSelectionSeq: number;
  currentSelectionSeq: number;
  currentSkillId: string | null;
  currentRelPath: string | null;
  originEditorVersion: number;
  currentEditorVersion: number;
}): { applyLoadedContent: boolean; showSavedNotice: boolean } {
  const stillSameTarget =
    params.currentSelectionSeq === params.originSelectionSeq &&
    params.currentSkillId === params.originSkillId &&
    params.currentRelPath === null;
  if (!stillSameTarget) {
    return { applyLoadedContent: false, showSavedNotice: false };
  }
  return {
    applyLoadedContent: true,
    showSavedNotice: params.currentEditorVersion === params.originEditorVersion,
  };
}

export function reconcileMcpSaveCompletion(params: {
  originSelectionSeq: number;
  currentSelectionSeq: number;
  originDraftVersion: number;
  currentDraftVersion: number;
}): "ignore" | "replace_draft" | "update_origin_only" {
  if (params.currentSelectionSeq !== params.originSelectionSeq) {
    return "ignore";
  }
  if (params.currentDraftVersion === params.originDraftVersion) {
    return "replace_draft";
  }
  return "update_origin_only";
}

export function reconcileMcpDeleteCompletion(params: {
  deletingName: string;
  currentPanelMode:
    | { kind: "empty" }
    | { kind: "new" }
    | { kind: "edit"; serverName: string }
    | { kind: "json" };
}): boolean {
  return (
    params.currentPanelMode.kind === "edit" &&
    params.currentPanelMode.serverName === params.deletingName
  );
}

export function reconcileMcpJsonApplyCompletion(params: {
  originSelectionSeq: number;
  currentSelectionSeq: number;
  originJsonVersion: number;
  currentJsonVersion: number;
}): "ignore" | "reset_to_saved" | "advance_base_revision" {
  if (params.currentSelectionSeq !== params.originSelectionSeq) {
    return "ignore";
  }
  if (params.currentJsonVersion === params.originJsonVersion) {
    return "reset_to_saved";
  }
  return "advance_base_revision";
}
