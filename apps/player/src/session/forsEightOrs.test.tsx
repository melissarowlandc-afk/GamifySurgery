import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { getServiceIncomeLine } from "@gamify-surgery/balance-config";
import {
  getBuildExitAccessValidation, getRoomStaffCapacity, PROTOTYPE_DOMAIN_CONTEXT as context,
  serializeGameState, type GameState,
} from "@gamify-surgery/game-domain";
import {
  hireStaff, operatingRoom, operatingRoomPlacement, orDoor, orNurse, ors, periopNurse, periopRoom, routineOr,
  seedOperatingRooms, surgeon, surgicalWing,
} from "../../../../packages/game-domain/tests/fors-eight-ors.fixture";
import { MobileBuildCatalog } from "../mobile/build/MobileBuildCatalog";
import { MobileEmployees } from "../mobile/manage/MobileEmployees";
import { noop, phoneFixture } from "../mobile/screenTestUtils";
import { BuildPanel } from "../ui/BuildPanel";
import { StaffPanel } from "../ui/StaffPanel";
import { encodeCloudSnapshot, loadCloudSnapshot } from "./cloud/snapshotCodec";
import { createFreshProfile, loadPrototypeProfile, PROTOTYPE_PROFILE_KEY } from "./prototypeStorage";
import { createPrototypePlayerView } from "./viewModels";

const layouts = ["desktop", "phone"] as const;
type Layout = typeof layouts[number];
const textOf = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

function buildButton(state: GameState, layout: Layout, definitionId: string) {
  const view = createPrototypePlayerView(state, null, false, null, true);
  const markup = layout === "phone"
    ? renderToStaticMarkup(<MobileBuildCatalog props={phoneFixture({ ...view, buildMode: true })}
      onChoose={noop} onOpenRoom={noop} onDoors={noop} />)
    : renderToStaticMarkup(<BuildPanel buildMode cashLabel={view.resourceBar.moneyLabel}
      roomOptions={view.roomOptions} ownedRooms={view.ownedRooms} lockedRoomOptions={view.lockedRoomOptions}
      placementOrientation={0} onEnterBuildMode={noop} onExitBuildMode={noop} onSelectRoom={noop}
      onCancelPlacement={noop} onRotatePlacement={noop} onUpgradeRoom={noop} onOpenRoom={noop}
      buildDoorTool={null} onBuildDoorToolChange={noop} onUndoBuildAction={noop} undoCount={0}
      exitBlockedReason={null} exitBlockedIssues={[]} onEndoscopySetupAction={noop} />);
  const attribute = layout === "phone" ? "data-build-room-option" : "data-room-definition-id";
  const card = [...markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0])
    .find(button => button.includes(`${attribute}="${definitionId}"`));
  expect(card, `${layout} must render the real ${definitionId} catalog card`).toBeDefined();
  return { text: textOf(card!), disabled: /\sdisabled(?:=|\s|>)/.test(card!.split(">")[0]!) };
}

function management(state: GameState, layout: Layout) {
  const view = createPrototypePlayerView(state, null, false, null);
  const roles = view.staffRoles.filter(role => role.id === orNurse);
  expect(roles).toHaveLength(1);
  return layout === "desktop"
    ? renderToStaticMarkup(<StaffPanel roles={roles} highlightedRoleId={orNurse}
      onHire={noop} onDecreaseSalary={noop} onIncreaseSalary={noop} onFire={noop} />)
    : renderToStaticMarkup(<MobileEmployees {...phoneFixture(view)} staffRoles={roles} highlightedRoleId={orNurse} />);
}

describe.each(layouts)("F-ORS on %s", layout => {
  it.each([7, 8])("quotes %i / 8 built and enables construction below eight", built => {
    const { state } = seedOperatingRooms(surgicalWing(), built);
    const card = buildButton(state, layout, operatingRoom);
    expect(card).toMatchObject({ text: expect.stringContaining(`${built} / 8 built`), disabled: built === 8 });
    if (built === 8) expect(card.text).toContain("Maximum 8 built.");
  });

  it("keeps the four-room recovery cap and shows eight installed OR Nurse positions", () => {
    const { state } = seedOperatingRooms(surgicalWing({ offices: true }), 8);
    const card = buildButton(state, layout, periopRoom);
    expect(card).toMatchObject({ text: expect.stringContaining("4 / 4 built"), disabled: true });
    expect(card.text).toContain("Maximum 4 built.");
    const roles = createPrototypePlayerView(state, null, false, null).staffRoles;
    for (const roleId of [orNurse, periopNurse, surgeon]) {
      expect(roles.find(role => role.id === roleId)).toMatchObject({ currentCount: 0, maximumCount: 8 });
    }
    expect(textOf(management(state, layout))).toContain("0/8");
  });

  it("shows 8/8 staffed and eight separate rendered OR Nurse stills after real hires", () => {
    const clinic = seedOperatingRooms(surgicalWing(), 8);
    const attempts = Array.from({ length: 8 }, (_, i) => clinic.hire(orNurse, i + 1));
    const markup = management(clinic.state, layout);
    const portraits = [...markup.matchAll(/<img\b[^>]*class="pixel-avatar-still"[^>]*\bsrc="([^"]+)"/g)]
      .map(match => match[1]);
    expect(textOf(markup), attempts.map(row => row?.message).join(" | ")).toContain("8/8");
    expect(portraits).toHaveLength(8);
    expect(new Set(portraits).size).toBe(8);
  });
});

function releasedFourRoomClinic(offices = false) {
  const clinic = surgicalWing({ offices });
  for (let index = 0; index < 4; index++) {
    const placement = operatingRoomPlacement(index);
    clinic.apply(placement);
    clinic.connect(placement.roomId, orDoor);
  }
  return clinic;
}

it("opens a released four-OR device save byte for byte without a migration write", () => {
  const { state } = releasedFourRoomClinic();
  const serializedState = serializeGameState(state);
  // Freeze only the release-69 raw size and digest of the command-built save.
  expect(Buffer.byteLength(serializedState)).toBe(393192);
  expect(createHash("sha256").update(serializedState).digest("hex"))
    .toBe("89f8e79dcf0ef1bd6402f7e1ae3f55285e3d2bcca1da308ba4149899a555a54a");
  const stored = JSON.stringify({ ...createFreshProfile(), activeCampaignId: state.campaignId,
    campaigns: [{ campaignId: state.campaignId, name: "Synthetic four-OR save", status: "resumable",
      createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: state.createdAtRealMs, serializedState }] });
  const storage = { getItem: vi.fn((key: string) => key === PROTOTYPE_PROFILE_KEY ? stored : null),
    setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() };
  vi.stubGlobal("window", { localStorage: storage });
  try {
    const { profile } = loadPrototypeProfile();
    const loaded = profile.campaigns.find(campaign => campaign.campaignId === state.campaignId)!.state;
    expect(serializeGameState(loaded)).toBe(serializedState);
    expect(ors(loaded)).toHaveLength(4);
    expect(getBuildExitAccessValidation(loaded, context).valid).toBe(true);
    expect(getRoomStaffCapacity(loaded, orNurse).capacity).toBe(4);
    expect(storage.getItem).toHaveBeenCalledWith(PROTOTYPE_PROFILE_KEY);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.clear).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the same in-progress operation and advances its clock after a four-OR account reopen", async () => {
  const clinic = releasedFourRoomClinic(true);
  for (const role of [orNurse, periopNurse, surgeon]) hireStaff(clinic, role, 1);
  clinic.apply({ type: "SET_SERVICE_APPOINTMENTS_ENABLED", enabled: true });
  clinic.apply({ type: "SET_PAUSED", paused: false });
  const operating = (state: GameState) => state.serviceOperations.find(op => op.incomeLineId === routineOr &&
    op.status === "in_service" && op.frozenOperationPhases?.[op.phaseIndex]?.roomDefinitionId === operatingRoom);
  const cadence = getServiceIncomeLine(routineOr)!.operation!.arrivalCadenceMinutes!;
  for (let minute = 0; minute < 2 * cadence && !operating(clinic.state); minute++) clinic.tick();
  const inProgress = operating(clinic.state);
  expect(inProgress).toBeDefined();
  clinic.apply({ type: "SET_PAUSED", paused: true });
  const state = clinic.state;
  const campaign = { campaignId: state.campaignId, name: "Synthetic four-OR operation", status: "resumable" as const,
    createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: state.createdAtRealMs,
    tutorial: { guidance: null, introDismissed: true, dailyRoutineTipAcknowledgments: [], dailyRoutinePause: false } };
  const lineage = { branchId: "fors.synthetic", sequence: 1, parents: [] };
  const { snapshot } = await encodeCloudSnapshot({ state, campaign, lineage });
  const { state: reloaded } = await loadCloudSnapshot({ snapshot, revision: "1", expectedRevision: "1",
    expectedCampaignId: state.campaignId, lineage });
  // Format 3 sorts object keys. Compare every saved value across that wire.
  expect(JSON.parse(serializeGameState(reloaded))).toEqual(JSON.parse(serializeGameState(state)));
  expect(operating(reloaded)).toEqual(inProgress);
  clinic.state = reloaded;
  clinic.apply({ type: "SET_PAUSED", paused: false });
  clinic.tick();
  expect(clinic.state.facilityTick).toBe(state.facilityTick + 1);
  expect(operating(clinic.state)).toMatchObject({ id: inProgress!.id, phaseEndsAtFacilityTick: inProgress!.phaseEndsAtFacilityTick,
    reservedRoomInstanceIds: inProgress!.reservedRoomInstanceIds, quoteFee: inProgress!.quoteFee });
});
