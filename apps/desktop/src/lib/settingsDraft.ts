import type {
  AppSettings,
  UpdateWebHostConfigInput,
  WebHostStatus,
} from "@marisa/shared";

export const DEFAULT_WEB_HOST_LISTEN_ADDR = "127.0.0.1";
export const DEFAULT_WEB_HOST_PORT = 14200;

export interface WebHostDraft {
  listenAddr: string;
  port: number;
  passwordInput: string;
  clearPassword: boolean;
  dirtyListenAddr?: boolean;
  dirtyPort?: boolean;
}

export function extractWebHostDraft(
  status: WebHostStatus | null | undefined
): WebHostDraft {
  return {
    listenAddr: status?.listenAddr || DEFAULT_WEB_HOST_LISTEN_ADDR,
    port: status?.port || DEFAULT_WEB_HOST_PORT,
    passwordInput: "",
    clearPassword: false,
    dirtyListenAddr: false,
    dirtyPort: false,
  };
}

export function mergeWebHostDraftOnStatusChange(
  draft: WebHostDraft,
  prevStatus: WebHostStatus | null | undefined,
  nextStatus: WebHostStatus | null | undefined
): WebHostDraft {
  if (!nextStatus) return draft;
  if (!prevStatus) {
    return extractWebHostDraft(nextStatus);
  }
  let changed = false;
  const next: WebHostDraft = { ...draft };
  if (
    !draft.dirtyListenAddr &&
    prevStatus.listenAddr !== nextStatus.listenAddr &&
    draft.listenAddr.trim() === prevStatus.listenAddr.trim()
  ) {
    next.listenAddr = nextStatus.listenAddr;
    changed = true;
  }
  if (
    !draft.dirtyPort &&
    prevStatus.port !== nextStatus.port &&
    draft.port === prevStatus.port
  ) {
    next.port = nextStatus.port;
    changed = true;
  }
  if (
    prevStatus.hasPassword !== nextStatus.hasPassword &&
    draft.passwordInput.length === 0 &&
    !nextStatus.hasPassword &&
    draft.clearPassword
  ) {
    next.clearPassword = false;
    changed = true;
  }
  return changed ? next : draft;
}

export function hasUnsavedWebHostDraft(
  draft: WebHostDraft,
  status: WebHostStatus | null | undefined
): boolean {
  if (!status) return false;
  return (
    draft.listenAddr.trim() !== status.listenAddr.trim() ||
    draft.port !== status.port ||
    draft.passwordInput.length > 0 ||
    (draft.clearPassword && status.hasPassword)
  );
}

export function buildWebHostConfigInput(
  draft: WebHostDraft,
  enabled: boolean
): UpdateWebHostConfigInput {
  const input: UpdateWebHostConfigInput = {
    enabled,
    listenAddr: draft.listenAddr.trim(),
    port: draft.port,
  };
  if (draft.passwordInput.length > 0) {
    input.password = draft.passwordInput;
  } else if (draft.clearPassword) {
    input.password = "";
  }
  return input;
}

export function buildWebHostStopInput(
  status: WebHostStatus | null | undefined
): UpdateWebHostConfigInput {
  return {
    enabled: false,
    listenAddr: status?.listenAddr || DEFAULT_WEB_HOST_LISTEN_ADDR,
    port: status?.port || DEFAULT_WEB_HOST_PORT,
  };
}

export function reconcileWebHostDraftAfterSave(
  current: WebHostDraft,
  submitted: WebHostDraft,
  nextStatus: WebHostStatus
): WebHostDraft {
  const listenUnchanged = current.listenAddr === submitted.listenAddr;
  const portUnchanged = current.port === submitted.port;
  const passwordUnchanged =
    current.passwordInput === submitted.passwordInput &&
    current.clearPassword === submitted.clearPassword;
  return {
    listenAddr: listenUnchanged ? nextStatus.listenAddr : current.listenAddr,
    port: portUnchanged ? nextStatus.port : current.port,
    passwordInput: passwordUnchanged ? "" : current.passwordInput,
    clearPassword: passwordUnchanged ? false : current.clearPassword,
    dirtyListenAddr: listenUnchanged ? false : true,
    dirtyPort: portUnchanged ? false : true,
  };
}

export type GeneralSettingsDraft = Pick<
  AppSettings,
  | "defaultApprovalMode"
  | "smartApprovalModel"
  | "defaultUpstreamProxyMode"
  | "defaultUpstreamProxyUrl"
  | "proxyNoProxy"
  | "verifySsl"
  | "sidecarIdleTimeoutSec"
  | "autoCheckUpdates"
  | "includePrereleaseUpdates"
>;

export type InstantSettingsKey =
  | "themeMode"
  | "sidebarProjectMode"
  | "notifyOnApproval"
  | "notifyOnCompletion"
  | "webSearchProvider";

export type InstantSettingsPatch = Partial<Pick<AppSettings, InstantSettingsKey>>;

export interface PendingInstantValue<K extends InstantSettingsKey = InstantSettingsKey> {
  value: AppSettings[K];
  seq: number;
}

export type PendingInstantMap = {
  [K in InstantSettingsKey]?: PendingInstantValue<K>;
};

export function extractGeneralDraft(settings: AppSettings): GeneralSettingsDraft {
  return {
    defaultApprovalMode: settings.defaultApprovalMode,
    smartApprovalModel: settings.smartApprovalModel ?? null,
    defaultUpstreamProxyMode: settings.defaultUpstreamProxyMode,
    defaultUpstreamProxyUrl: settings.defaultUpstreamProxyUrl ?? null,
    proxyNoProxy: settings.proxyNoProxy ?? "",
    verifySsl: settings.verifySsl ?? true,
    sidecarIdleTimeoutSec: settings.sidecarIdleTimeoutSec,
    autoCheckUpdates: settings.autoCheckUpdates,
    includePrereleaseUpdates: settings.includePrereleaseUpdates,
  };
}

/**
 * Merge persisted settings changes into the user's unsaved general draft.
 * Only fields whose persisted values actually changed are updated, so toggling
 * instant switches (theme, sidebar mode, desktop notifications) never discards
 * unsaved edits in the general form.
 */
export function mergeGeneralDraftOnSettingsChange(
  draft: GeneralSettingsDraft,
  prevSettings: AppSettings,
  nextSettings: AppSettings
): GeneralSettingsDraft {
  let changed = false;
  const next: GeneralSettingsDraft = { ...draft };

  if (prevSettings.defaultApprovalMode !== nextSettings.defaultApprovalMode) {
    next.defaultApprovalMode = nextSettings.defaultApprovalMode;
    changed = true;
  }
  if ((prevSettings.smartApprovalModel ?? null) !== (nextSettings.smartApprovalModel ?? null)) {
    next.smartApprovalModel = nextSettings.smartApprovalModel ?? null;
    changed = true;
  }
  if (prevSettings.defaultUpstreamProxyMode !== nextSettings.defaultUpstreamProxyMode) {
    next.defaultUpstreamProxyMode = nextSettings.defaultUpstreamProxyMode;
    changed = true;
  }
  if (
    (prevSettings.defaultUpstreamProxyUrl ?? null) !==
    (nextSettings.defaultUpstreamProxyUrl ?? null)
  ) {
    next.defaultUpstreamProxyUrl = nextSettings.defaultUpstreamProxyUrl ?? null;
    changed = true;
  }
  if (prevSettings.proxyNoProxy !== nextSettings.proxyNoProxy) {
    next.proxyNoProxy = nextSettings.proxyNoProxy ?? "";
    changed = true;
  }
  if (prevSettings.verifySsl !== nextSettings.verifySsl) {
    next.verifySsl = nextSettings.verifySsl ?? true;
    changed = true;
  }
  if (prevSettings.sidecarIdleTimeoutSec !== nextSettings.sidecarIdleTimeoutSec) {
    next.sidecarIdleTimeoutSec = nextSettings.sidecarIdleTimeoutSec;
    changed = true;
  }
  if (prevSettings.autoCheckUpdates !== nextSettings.autoCheckUpdates) {
    next.autoCheckUpdates = nextSettings.autoCheckUpdates;
    changed = true;
  }
  if (prevSettings.includePrereleaseUpdates !== nextSettings.includePrereleaseUpdates) {
    next.includePrereleaseUpdates = nextSettings.includePrereleaseUpdates;
    changed = true;
  }

  return changed ? next : draft;
}

export function hasUnsavedGeneralDraft(
  draft: GeneralSettingsDraft,
  settings: AppSettings
): boolean {
  return (
    draft.defaultApprovalMode !== settings.defaultApprovalMode ||
    (draft.smartApprovalModel ?? null) !== (settings.smartApprovalModel ?? null) ||
    draft.defaultUpstreamProxyMode !== settings.defaultUpstreamProxyMode ||
    (draft.defaultUpstreamProxyUrl ?? "") !== (settings.defaultUpstreamProxyUrl ?? "") ||
    draft.proxyNoProxy !== (settings.proxyNoProxy ?? "") ||
    draft.verifySsl !== (settings.verifySsl ?? true) ||
    draft.sidecarIdleTimeoutSec !== settings.sidecarIdleTimeoutSec ||
    draft.autoCheckUpdates !== settings.autoCheckUpdates ||
    draft.includePrereleaseUpdates !== settings.includePrereleaseUpdates
  );
}

export function hasUnsavedUpdateDraft(
  draft: GeneralSettingsDraft,
  settings: AppSettings
): boolean {
  return (
    draft.defaultUpstreamProxyMode !== settings.defaultUpstreamProxyMode ||
    (draft.defaultUpstreamProxyUrl ?? "") !== (settings.defaultUpstreamProxyUrl ?? "") ||
    draft.proxyNoProxy !== (settings.proxyNoProxy ?? "") ||
    draft.verifySsl !== (settings.verifySsl ?? true) ||
    draft.autoCheckUpdates !== settings.autoCheckUpdates ||
    draft.includePrereleaseUpdates !== settings.includePrereleaseUpdates
  );
}

export function beginPendingInstantPatch(
  prev: PendingInstantMap,
  patch: InstantSettingsPatch,
  seq: number
): PendingInstantMap {
  const next: PendingInstantMap = { ...prev };
  if (patch.themeMode !== undefined) {
    next.themeMode = { value: patch.themeMode, seq };
  }
  if (patch.sidebarProjectMode !== undefined) {
    next.sidebarProjectMode = { value: patch.sidebarProjectMode, seq };
  }
  if (patch.notifyOnApproval !== undefined) {
    next.notifyOnApproval = { value: patch.notifyOnApproval, seq };
  }
  if (patch.notifyOnCompletion !== undefined) {
    next.notifyOnCompletion = { value: patch.notifyOnCompletion, seq };
  }
  if (patch.webSearchProvider !== undefined) {
    next.webSearchProvider = { value: patch.webSearchProvider, seq };
  }
  return next;
}

export function finishPendingInstantPatch(
  prev: PendingInstantMap,
  patch: InstantSettingsPatch,
  seq: number
): PendingInstantMap {
  let changed = false;
  const next: PendingInstantMap = { ...prev };
  const keys = Object.keys(patch) as InstantSettingsKey[];
  for (const key of keys) {
    if (next[key]?.seq === seq) {
      delete next[key];
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function resolveInstantValue<K extends InstantSettingsKey>(
  settings: AppSettings,
  pending: PendingInstantMap,
  key: K,
  fallback: AppSettings[K]
): AppSettings[K] {
  const entry = pending[key];
  if (entry !== undefined) {
    return entry.value;
  }
  return settings[key] ?? fallback;
}

/**
 * Serialize settings mutation RPCs so rapid toggles or concurrent edits apply
 * in submission order and an older slow response can never overwrite a newer
 * persisted snapshot.
 */
export function createSerializedSettingsUpdater(
  save: (patch: Partial<AppSettings>) => Promise<AppSettings>,
  apply: (updated: AppSettings) => void
): (patch: Partial<AppSettings>) => Promise<AppSettings> {
  let tail: Promise<void> = Promise.resolve();
  return (patch: Partial<AppSettings>) => {
    const run = tail.then(async () => {
      const updated = await save(patch);
      apply(updated);
      return updated;
    });
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
}
