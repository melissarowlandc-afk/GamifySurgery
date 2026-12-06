import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { serializeGameState, type GameState, type PlacedRoom } from "@gamify-surgery/game-domain";
import { roomAt } from "../../../../packages/game-domain/tests/fixtures/b019-in-use-remodel";
import {
  collectionClinic, collectionOperation, collectionRoomId, collectionTarget, collectorId, turnedContact,
} from "../../../../packages/game-domain/tests/fixtures/b019b-in-use-rotate";
import { showCommandProblem } from "../diagnostics/problemDiagnostics";
import { FacilityCanvas } from "../facility/FacilityCanvas";
import { resolveApprovedRoomActorSupports } from "../facility/approvedRoomPresentation";
import { motionFixture, type MotionFixture } from "../facility/visibleMotionClock.fixture";
import { motionGames } from "../facility/visibleMotionPhaser.fixture";
import { createFreshProfile, loadPrototypeProfile, PROTOTYPE_PROFILE_KEY } from "./prototypeStorage";
import { usePrototypeSession, type PrototypeSession } from "./usePrototypeSession";
import { createPrototypePlayerView } from "./viewModels";

vi.mock("phaser", async () => ({ default: (await import("../facility/visibleMotionPhaser.fixture")).motionPhaserNamespace() }));

let clock: MotionFixture | undefined;
afterEach(async () => {
  await clock?.dispose();
  clock = undefined;
  showCommandProblem(null);
});

async function device(state: GameState) {
  const frames = clock = await motionFixture();
  const storage = new Map<string, string>();
  const write = vi.fn((key: string, value: string) => storage.set(key, value));
  Object.assign(frames.env.browser, { localStorage: { getItem: (key: string) => storage.get(key) ?? null,
    setItem: write, removeItem: (key: string) => storage.delete(key) } });
  const profile = { ...createFreshProfile(), activeCampaignId: state.campaignId, tutorialsEnabled: false,
    tutorialGuidanceByCampaign: { [state.campaignId]: { version: 2 as const, mode: "off" as const, exposedTopicIds: [] } },
    campaigns: [{ campaignId: state.campaignId, name: "Synthetic B-019 collection", status: "resumable" as const,
      createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: state.createdAtRealMs, state }] };
  let session!: PrototypeSession;
  function Device() {
    session = usePrototypeSession({ profile, notice: "Public collection rotation fixture" });
    const facility = createPrototypePlayerView(session.state, null, false, null).facility;
    return <FacilityCanvas viewModel={{ ...facility, buildMode: session.buildMode }} onPlaceRoom={() => true} />;
  }
  await frames.env.render(<Device />);
  const game = motionGames.at(-1)!, scene = game.config.scene;
  vi.spyOn(scene, "ensureLevelFiveAtlases").mockImplementation(() => {});
  return { frames, game, scene, session: () => session,
    action: async (perform: (value: PrototypeSession) => unknown) => { await act(async () => { await perform(session); }); },
    writes: () => write.mock.calls.filter(([key]) => key === PROTOTYPE_PROFILE_KEY).length,
    saved: () => loadPrototypeProfile().profile.campaigns.find(row => row.campaignId === state.campaignId)!.state };
}

type Device = Awaited<ReturnType<typeof device>>;

async function rotate(d: Device) {
  await d.action(session => session.selectRoom(collectionRoomId));
  await d.action(session => session.beginMoveSelectedRoom());
  expect(d.session().movingRoomInstanceId).toBe(collectionRoomId);
  await d.action(session => session.rotatePlacement());
  expect(d.session().placementOrientation, d.session().announcement).toBe(270);
  expect(d.session().mobileBuildActions.previewPlacement(collectionTarget.x, collectionTarget.y)).toMatchObject({ valid: true, cost: 0 });
  await d.action(session => session.placeRoom(collectionTarget.x, collectionTarget.y));
  expect(roomAt(d.session().state, collectionRoomId), d.session().announcement).toMatchObject(collectionTarget);
}

function painted(d: Device, key: string) {
  const draw = d.game.draws.get(key), { originX, originY, tileSize } = d.scene.worldLayout;
  const sprite = d.scene.characterGraphics.get(key);
  expect(draw, key).toBeDefined();
  expect(sprite, key).toBeTruthy();
  return { x: (draw.centerX - originX) / tileSize, y: (draw.baseY - originY) / tileSize,
    pose: draw.pose, sprite, supportId: sprite.getData("actor-support-id") };
}

function checkSupports(d: Device, room: PlacedRoom, keys: readonly string[], label: string) {
  const supports = resolveApprovedRoomActorSupports(room.roomDefinitionId, room.orientation);
  return ["chair:patient", "stool:clinician"].map((id, index) => {
    const contact = supports.find(support => support.id === id)!;
    expect(contact, label).toBeDefined();
    const actor = painted(d, keys[index]!);
    expect(actor.supportId, label).toBe(id);
    expect(actor.pose, label).toBe("seated");
    expect(actor.x, label).toBeCloseTo(room.x + contact.seat.x, 3);
    expect(actor.y, label).toBeCloseTo(room.y + contact.seat.y, 3);
    return actor;
  });
}

const actorKeys = (state: GameState) => [
  `character:service-visitor:${collectionOperation(state).actorId}`, `character:staff:${collectorId}`,
];

it("carries the seated collection pair on session Rotate while paused and restores the device save exactly on Undo", async () => {
  const d = await device(collectionClinic());
  await d.action(session => session.enterBuildMode());
  const before = d.session().state, text = serializeGameState(before), work = collectionOperation(before);
  const room = roomAt(before, collectionRoomId), keys = actorKeys(before);
  expect(work.status).toBe("in_service");
  expect(work.reservedEmployeeIds).toEqual([collectorId]);
  await d.frames.advance(0);
  const initial = checkSupports(d, room, keys, "Pre-painted chair and stool");
  const founder = painted(d, "character:founder");

  const writeStart = d.writes();
  await d.action(session => session.beginPlacement("room.hallway"));
  await d.action(session => session.placeRoom(0, 0));
  const editWrites = d.writes() - writeStart;
  await d.action(session => session.undoBuildAction());
  const undoWrites = d.writes() - writeStart - editWrites;
  expect(editWrites).toBeGreaterThan(0);
  expect(undoWrites).toBeGreaterThan(0);
  expect(serializeGameState(d.saved()) === text, "Ordinary edit Undo restores the opening bytes").toBe(true);

  const start = d.writes();
  await rotate(d);
  const rotated = d.session().state, target = roomAt(rotated, collectionRoomId);
  expect(d.session().buildMode).toBe(true);
  expect(rotated.paused).toBe(true);
  expect(rotated.facilityTick).toBe(before.facilityTick);
  expect(collectionOperation(rotated)).toMatchObject({ id: work.id, status: work.status,
    location: turnedContact(work.location!, room, target), phaseEndsAtFacilityTick: work.phaseEndsAtFacilityTick,
    reservedRoomInstanceIds: work.reservedRoomInstanceIds, reservedEmployeeIds: work.reservedEmployeeIds });
  expect(d.writes() - start).toBe(editWrites);
  expect(serializeGameState(d.saved()) === serializeGameState(rotated), "Rotate is durable while still paused").toBe(true);

  await d.frames.advance(0);
  checkSupports(d, target, keys, "First paused frame after Rotate").forEach((actor, index) => {
    expect(actor.sprite).toBe(initial[index]!.sprite);
  });
  expect(painted(d, "character:founder")).toEqual(founder);
  await d.action(session => session.undoBuildAction());
  expect(d.writes() - start - editWrites).toBe(undoWrites);
  expect(serializeGameState(d.session().state) === text, "Live Undo restores the opening bytes").toBe(true);
  expect(serializeGameState(d.saved()) === text, "Device Undo restores the opening bytes").toBe(true);
  await d.frames.advance(0);
  expect(checkSupports(d, room, keys, "Undo before Done")).toEqual(initial);

  await rotate(d);
  await d.action(session => session.exitBuildMode());
  expect(d.session().buildMode).toBe(false);
  await d.frames.advance(0);
  checkSupports(d, target, keys, "First zero-delta frame after Done");
  await d.action(session => session.togglePause());
  expect(d.session().state.paused).toBe(false);
  await d.frames.advance(1);
  checkSupports(d, target, keys, "First playable frame");
  expect(d.session().state.facilityTick).toBe(before.facilityTick);
});

it("paints the authored fractional supports in a natively placed 270-degree room and keeps rotated purchases", async () => {
  // Keep the projection oracle tied to a real, independently earned collection.
  const fixture = collectionClinic("working", true), d = await device(fixture);
  await d.frames.advance(0);
  checkSupports(d, roomAt(fixture, collectionRoomId), actorKeys(fixture), "Native 270-degree furniture");
  await d.action(session => session.enterBuildMode());
  await d.action(session => session.beginPlacement("room.phlebotomy"));
  await d.action(session => session.rotatePlacement());
  expect(d.session().placementOrientation).toBe(270);
  await d.action(session => session.placeRoom(10, 10));
  expect(d.session().state.rooms.find(room => room.x === 10 && room.y === 10))
    .toMatchObject({ roomDefinitionId: "room.phlebotomy", orientation: 270 });
});

it("offers and commits the same 270-degree session turn when the Phlebotomy Station is idle", async () => {
  const d = await device(collectionClinic("idle"));
  await d.action(session => session.enterBuildMode());
  const before = serializeGameState(d.session().state);
  await rotate(d);
  expect(d.session().buildUndoCount).toBe(1);
  await d.action(session => session.undoBuildAction());
  expect(serializeGameState(d.saved()) === before).toBe(true);
});
