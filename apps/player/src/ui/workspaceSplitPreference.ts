import { setAuxiliaryItem } from "../session/storagePressure";
export const WORKSPACE_SPLIT_PREFERENCE_KEY = "gamify-surgery.ui.workspace-split.v1";
export const DEFAULT_WORKSPACE_MAP_SHARE = 0.44;
export const MINIMUM_MAP_HEIGHT = 220;
export const MINIMUM_DESK_HEIGHT = 190;
export const WORKSPACE_DIVIDER_HEIGHT = 18;
export const MINIMUM_WORKSPACE_MAP_SHARE = 0.2;
export const MAXIMUM_WORKSPACE_MAP_SHARE = 0.8;
const MINIMUM_PANES_HEIGHT = MINIMUM_MAP_HEIGHT + MINIMUM_DESK_HEIGHT;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function getWorkspaceStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

export function resolveWorkspaceRows(
  requestedShare: number,
  workspaceHeight: number,
) {
  const dividerHeight = clamp(workspaceHeight, 0, WORKSPACE_DIVIDER_HEIGHT);
  const panesHeight = Math.max(0, workspaceHeight - dividerHeight);
  // If both floors cannot fit, shrink them in proportion to each other.
  const mapHeight = panesHeight < MINIMUM_PANES_HEIGHT
    ? panesHeight * (MINIMUM_MAP_HEIGHT / MINIMUM_PANES_HEIGHT)
    : clamp(requestedShare * panesHeight, MINIMUM_MAP_HEIGHT, panesHeight - MINIMUM_DESK_HEIGHT);

  return { mapHeight, dividerHeight, deskHeight: panesHeight - mapHeight };
}

export function clampWorkspaceMapShare(
  requestedShare: number,
  workspaceHeight: number,
): number {
  const preferredShare = clamp(
    requestedShare,
    MINIMUM_WORKSPACE_MAP_SHARE,
    MAXIMUM_WORKSPACE_MAP_SHARE,
  );
  const panesHeight = workspaceHeight - WORKSPACE_DIVIDER_HEIGHT;
  if (panesHeight < MINIMUM_PANES_HEIGHT) return preferredShare;

  return clamp(preferredShare, MINIMUM_MAP_HEIGHT / panesHeight, (panesHeight - MINIMUM_DESK_HEIGHT) / panesHeight);
}

export function workspaceMapShareFromPointer(
  clientY: number,
  workspaceTop: number,
  workspaceHeight: number,
): number {
  const usableHeight = Math.max(
    1,
    workspaceHeight - WORKSPACE_DIVIDER_HEIGHT,
  );
  return clampWorkspaceMapShare(
    (clientY - workspaceTop - WORKSPACE_DIVIDER_HEIGHT / 2) / usableHeight,
    workspaceHeight,
  );
}

export function readWorkspaceMapShare(
  storage: StorageLike | null | undefined,
): number {
  if (!storage) {
    return DEFAULT_WORKSPACE_MAP_SHARE;
  }
  try {
    const stored = Number(storage.getItem(WORKSPACE_SPLIT_PREFERENCE_KEY));
    return Number.isFinite(stored) &&
      stored >= MINIMUM_WORKSPACE_MAP_SHARE &&
      stored <= MAXIMUM_WORKSPACE_MAP_SHARE
      ? stored
      : DEFAULT_WORKSPACE_MAP_SHARE;
  } catch {
    return DEFAULT_WORKSPACE_MAP_SHARE;
  }
}

export function writeWorkspaceMapShare(
  storage: StorageLike | null | undefined,
  share: number,
): void {
  if (!storage || !Number.isFinite(share)) {
    return;
  }
  try {
    setAuxiliaryItem(storage, WORKSPACE_SPLIT_PREFERENCE_KEY, String(share));
  } catch {
    // Storage is optional UI polish.
  }
}
