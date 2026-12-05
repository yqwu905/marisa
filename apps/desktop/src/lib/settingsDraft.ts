import type { AppSettings } from "@marisa/shared";

export type GeneralSettingsDraft = Pick<
  AppSettings,
  | "defaultApprovalMode"
  | "smartApprovalModel"
  | "defaultUpstreamProxyMode"
  | "defaultUpstreamProxyUrl"
  | "sidecarIdleTimeoutSec"
  | "autoCheckUpdates"
  | "includePrereleaseUpdates"
>;

export type InstantSettingsKey =
  | "themeMode"
  | "sidebarProjectMode"
  | "notifyOnApproval"
  | "notifyOnCompletion";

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
