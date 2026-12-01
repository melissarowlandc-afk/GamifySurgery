import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WORKSPACE_MAP_SHARE,
  WORKSPACE_SPLIT_PREFERENCE_KEY,
  clampWorkspaceMapShare,
  readWorkspaceMapShare,
  resolveWorkspaceRows,
  workspaceMapShareFromPointer,
  writeWorkspaceMapShare,
} from "./workspaceSplitPreference";

describe("workspace splitter", () => {
  it("clamps against the map and desk minimums when the workspace can fit them", () => {
    expect(clampWorkspaceMapShare(0.05, 700)).toBeCloseTo(220 / 682);
    expect(clampWorkspaceMapShare(0.95, 700)).toBeCloseTo(1 - 190 / 682);
  });

  it("keeps input within the persisted range even when both panes have spare height", () => {
    expect(clampWorkspaceMapShare(0.05, 1200)).toBe(0.2);
    expect(clampWorkspaceMapShare(0.95, 1200)).toBe(0.8);
  });

  it("keeps compact workspaces proportional and derives a pointer share", () => {
    expect(clampWorkspaceMapShare(0.05, 350)).toBe(0.2);
    expect(workspaceMapShareFromPointer(450, 100, 700)).toBeCloseTo(0.5);
  });

  it("uses a guarded versioned storage preference", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    writeWorkspaceMapShare(storage, 0.53);
    expect(values.get(WORKSPACE_SPLIT_PREFERENCE_KEY)).toBe("0.53");
    expect(readWorkspaceMapShare(storage)).toBe(0.53);
    values.set(WORKSPACE_SPLIT_PREFERENCE_KEY, "not-a-share");
    expect(readWorkspaceMapShare(storage)).toBe(DEFAULT_WORKSPACE_MAP_SHARE);
    values.set(WORKSPACE_SPLIT_PREFERENCE_KEY, "0.9");
    expect(readWorkspaceMapShare(storage)).toBe(DEFAULT_WORKSPACE_MAP_SHARE);
  });

  it("falls back when storage is unavailable or throws", () => {
    expect(readWorkspaceMapShare(null)).toBe(DEFAULT_WORKSPACE_MAP_SHARE);
    expect(
      readWorkspaceMapShare({
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {},
      }),
    ).toBe(DEFAULT_WORKSPACE_MAP_SHARE);
    expect(() =>
      writeWorkspaceMapShare(
        {
          getItem: () => null,
          setItem: () => {
            throw new Error("blocked");
          },
        },
        0.5,
      ),
    ).not.toThrow();
  });
});

describe("desktop workspace rows", () => {
  it.each([
    { share: DEFAULT_WORKSPACE_MAP_SHARE, map: 311.08, desk: 395.92 },
    { share: 0.28, map: 220, desk: 487 },
    { share: 0.77, map: 517, desk: 190 },
  ])("fills a 725 px workspace with a requested map share of $share", ({ share, map, desk }) => {
    const rows = resolveWorkspaceRows(share, 725);
    expect(rows.mapHeight).toBeCloseTo(map);
    expect(rows.deskHeight).toBeCloseTo(desk);
    expect(rows.dividerHeight).toBe(18);
    expect(rows.mapHeight + rows.dividerHeight + rows.deskHeight).toBeCloseTo(725);
  });

  it.each([0.2, 0.8])("uses exactly both floors at 428 px with a requested share of %s", (share) => {
    expect(resolveWorkspaceRows(share, 428)).toEqual({ mapHeight: 220, dividerHeight: 18, deskHeight: 190 });
  });

  it("shrinks both floors proportionally and fills a 350 px workspace", () => {
    const rows = resolveWorkspaceRows(0.77, 350);
    expect(rows.mapHeight / 220).toBeCloseTo(rows.deskHeight / 190);
    expect(rows.dividerHeight).toBe(18);
    expect(rows.mapHeight + rows.dividerHeight + rows.deskHeight).toBeCloseTo(350);
  });

  it.each([0, 17])("keeps all tracks within a %i px workspace", (height) => {
    expect(resolveWorkspaceRows(0.44, height)).toEqual({ mapHeight: 0, dividerHeight: height, deskHeight: 0 });
  });

  it.each([0.28, 0.77])("restores the requested %s split after shrinking and growing", (share) => {
    const storage = { getItem: () => String(share), setItem: vi.fn() };
    const requestedShare = readWorkspaceMapShare(storage);
    const tallHeight = 890.375;
    const tall = resolveWorkspaceRows(requestedShare, tallHeight);
    expect(tall.mapHeight).toBeCloseTo(share * (tallHeight - 18));
    const short = resolveWorkspaceRows(requestedShare, 725.375);
    expect(Math.abs(short.mapHeight - share * (725.375 - 18))).toBeGreaterThan(1);
    expect(short.mapHeight + short.dividerHeight + short.deskHeight).toBeCloseTo(725.375);
    expect(resolveWorkspaceRows(requestedShare, tallHeight)).toEqual(tall);
    expect(readWorkspaceMapShare(storage)).toBe(share);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
