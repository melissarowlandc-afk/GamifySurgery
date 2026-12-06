import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  getFacilityAccessValidation, serializeGameState, type GameState, type GridPoint,
} from "@gamify-surgery/game-domain";
import {
  executiveRoomId, executiveTarget, levelFiveClinic, pediatricRoomId, pediatricTarget, pediatricVisit,
  roomAt, translated,
} from "../../../../packages/game-domain/tests/fixtures/b019-in-use-remodel";
import { FacilityCanvas } from "../facility/FacilityCanvas";
import { motionFixture } from "../facility/visibleMotionClock.fixture";
import { motionGames } from "../facility/visibleMotionPhaser.fixture";
import { cleanupPhoneTests, phoneTestDom } from "../ui/testDomHarness";
import { cloudCampaignStorageKey } from "./accountStorageKey";
import { cloudCodec } from "./cloud/codecWorker";
import { prepareJournal } from "./cloud/journalCodec";
import { journalRowText } from "./localJournal";
import { mountOperationalController } from "./cloud/operationalControllerTestSupport";
import { operationalSessionFixture } from "./cloud/operationalSessionTestSupport";
import { encodeCloudSnapshot, loadCloudSnapshot } from "./cloud/snapshotCodec";
import { createFreshProfile, loadPrototypeProfile, PROTOTYPE_PROFILE_KEY } from "./prototypeStorage";
import { usePrototypeSession, type PrototypeSession } from "./usePrototypeSession";
import { createPrototypePlayerView } from "./viewModels";

vi.mock("phaser", async () => ({ default: (await import("../facility/visibleMotionPhaser.fixture")).motionPhaserNamespace() }));

type SessionAction = (fn: (session: PrototypeSession) => unknown) => Promise<void>;
type MotionFixture = Awaited<ReturnType<typeof motionFixture>>;
let motion: MotionFixture | undefined;
afterEach(async () => {
  if (motion) await motion.dispose();
  else await cleanupPhoneTests();
  motion = undefined;
  vi.restoreAllMocks();
});

async function device(state: GameState, controlled?: MotionFixture) {
  const env = controlled?.env ?? phoneTestDom();
  if (!controlled) Object.assign(env.browser, { setInterval: vi.fn(() => 1), clearInterval: vi.fn() });
  const stored = new Map<string, string>();
  const write = vi.fn((key: string, value: string) => { stored.set(key, value); });
  Object.assign(env.browser, { localStorage: {
    getItem: (key: string) => stored.get(key) ?? null, setItem: write, removeItem: (key: string) => stored.delete(key),
  } });
  const profile = { ...createFreshProfile(), activeCampaignId: state.campaignId, tutorialsEnabled: false,
    tutorialGuidanceByCampaign: { [state.campaignId]: { version: 2 as const, mode: "off" as const, exposedTopicIds: [] } },
    campaigns: [{ campaignId: state.campaignId, name: "Synthetic B-019 clinic", status: "resumable" as const,
      createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: state.createdAtRealMs, state }] };
  let session!: PrototypeSession;
  function Device() {
    session = usePrototypeSession({ profile, notice: "Public B-019 clinic" });
    if (!controlled) return null;
    const facility = createPrototypePlayerView(session.state, null, false, null).facility;
    return <FacilityCanvas viewModel={{ ...facility, buildMode: session.buildMode }} onPlaceRoom={() => true} />;
  }
  await env.render(<Device />);
  return {
    current: () => session,
    action: async (fn: (value: PrototypeSession) => unknown) => { await act(async () => { await fn(session); }); },
    saveWrites: () => write.mock.calls.filter(([key]) => key === PROTOTYPE_PROFILE_KEY).length,
    reopened: () => loadPrototypeProfile().profile.campaigns.find(row => row.campaignId === state.campaignId)!.state,
  };
}

async function move(action: SessionAction, current: () => PrototypeSession, roomId: string, to: GridPoint) {
  await action(session => session.selectRoom(roomId));
  await action(session => session.beginMoveSelectedRoom());
  expect(current().movingRoomInstanceId, current().announcement).toBe(roomId);
  expect(current().mobileBuildActions.previewPlacement(to.x, to.y)).toMatchObject({ valid: true });
  await action(session => session.placeRoom(to.x, to.y));
  expect(roomAt(current().state, roomId), current().announcement).toMatchObject(to);
  expect(current().buildMode).toBe(true);
}

async function renderedDevice(state: GameState, clock: MotionFixture) {
  const session = await device(state, clock);
  const game = motionGames.at(-1)!, scene = game.config.scene;
  // Stub atlas transport at the same layer as the native frame fixture.
  // The production scene chooses the pose, support and ground contact.
  vi.spyOn(scene, "ensureLevelFiveAtlases").mockImplementation(() => {});
  return { ...session, game, scene };
}

function exact(actual: GameState, expected: string, message: string) {
  const text = serializeGameState(actual);
  expect(text === expected, `${message} (${Buffer.byteLength(text)} vs ${Buffer.byteLength(expected)} UTF-8 bytes)`).toBe(true);
}

it("device Undo restores the same busy room, accepted care and saved bytes in LIFO order, at ordinary edit write cadence", async () => {
  const d = await device(levelFiveClinic());
  await d.action(s => s.enterBuildMode());
  const before = d.current().state, text = serializeGameState(before);
  const baselineWrites = d.saveWrites();
  await d.action(s => s.beginPlacement("room.hallway"));
  await d.action(s => s.placeRoom(0, 0));
  const ordinaryEditWrites = d.saveWrites() - baselineWrites;
  await d.action(s => s.undoBuildAction());
  const ordinaryUndoWrites = d.saveWrites() - baselineWrites - ordinaryEditWrites;
  expect(ordinaryEditWrites).toBeGreaterThan(0);
  expect(ordinaryUndoWrites).toBeGreaterThan(0);
  console.info("B019 ordinary device write budget", { edit: ordinaryEditWrites, undo: ordinaryUndoWrites });
  exact(d.reopened(), text, "ordinary device Undo");

  const start = d.saveWrites(), visit = pediatricVisit(before);
  await move(d.action, d.current, pediatricRoomId, pediatricTarget);
  const moved = d.current().state, movedText = serializeGameState(moved), carried = pediatricVisit(moved);
  expect(carried.patient.id).toBe(visit.patient.id);
  expect(carried.patient.phaseEndsAtFacilityTick).toBe(visit.patient.phaseEndsAtFacilityTick);
  expect(carried.patient.location).toEqual(translated(visit.patient.location!, roomAt(before, pediatricRoomId), pediatricTarget));
  expect(moved.facilityTick).toBe(before.facilityTick);
  expect(d.saveWrites() - start).toBe(ordinaryEditWrites);
  exact(d.reopened(), movedText, "device publishes the moved clinic before Done");
  const door = moved.doors.find(row => row.roomId === pediatricRoomId)!;
  await d.action(s => s.removeDoor(door.id));
  expect(d.current().buildUndoCount).toBe(2);
  await d.action(s => s.undoBuildAction());
  exact(d.reopened(), movedText, "first Undo restores just the door edit");
  const beforeUndo = d.saveWrites();
  await d.action(s => s.undoBuildAction());
  expect(d.saveWrites() - beforeUndo).toBe(ordinaryUndoWrites);
  exact(d.current().state, text, "second Undo restores the pre-Move clinic");
  exact(d.reopened(), text, "second Undo restores the pre-Move device save");
  expect(d.current().buildUndoCount).toBe(0);
});

it.each(["occupied Executive control", "busy pediatric disconnected"] as const)("%s: account Move and Undo publish byte-exact format-3 game state", async mode => {
  const busy = mode === "busy pediatric disconnected";
  const engine = await operationalSessionFixture({}, levelFiveClinic());
  try {
    const d = await mountOperationalController(engine.session, engine.scope.accountId);
    await d.action(s => s.enterBuildMode());
    const before = d.current().state, text = serializeGameState(before);
    const key = cloudCampaignStorageKey(engine.scope), journal = engine.cache.journal!;
    const open = async (label: string) => {
      expect(await engine.session.durable()).toBe(true);
      const saved = await prepareJournal(journal, key, cloudCodec, { local: true, encode: false });
      expect(saved?.state, "real account journal state").toBeDefined();
      const lineage = { branchId: "b019.synthetic", sequence: 1, parents: [] };
      const payload = await encodeCloudSnapshot({ state: saved!.state!, campaign: engine.session.metadata, lineage });
      const opened = await loadCloudSnapshot({ snapshot: payload.snapshot, revision: "1", expectedRevision: "1",
        expectedCampaignId: before.campaignId, lineage });
      const nativeJournal = (await journal.read(key))!;
      console.info(`B019 account ${mode} ${label}`, { game: payload.sizes.decodedGameBytes, format3: payload.sizes.snapshotRawBytes,
        journalRows: nativeJournal.rows.length, tailBytes: nativeJournal.rows.reduce((sum, row) => sum + Buffer.byteLength(journalRowText(row)), 0) });
      return opened.state;
    };
    exact(await open("opening"), text, "original format-3 opening");
    const roomId = busy ? pediatricRoomId : executiveRoomId;
    const commandTarget = busy ? { x: 26, y: 17 } : executiveTarget;
    if (busy) expect(pediatricVisit(before).patient.phaseEndsAtFacilityTick).toBeGreaterThan(before.facilityTick);
    await move(d.action, d.current, roomId, commandTarget);
    const moved = d.current().state, movedText = serializeGameState(moved);
    expect(moved.facilityTick).toBe(before.facilityTick);
    expect(getFacilityAccessValidation(moved).valid).toBe(!busy);
    if (busy) {
      await d.action(s => s.exitBuildMode());
      expect(d.current().buildMode).toBe(true);
      expect(d.current().buildExitBlockedIssues.join(" ")).toContain("Pediatric Examination Room");
      exact(d.current().state, movedText, "refused Done preserves all work");
    }

    const opened = await open("moved");
    expect(opened).toEqual(moved);
    expect(opened.paused).toBe(true);
    const door = moved.doors.find(row => row.roomId === roomId)!;
    await d.action(s => s.removeDoor(door.id));
    expect(d.current().buildUndoCount).toBe(2);
    await d.action(s => s.undoBuildAction());
    exact(d.current().state, movedText, "first account Undo restores only the door");
    exact(await open("door Undo"), serializeGameState(opened), "first Undo byte-exact against the earlier format-3 opening");
    await d.action(s => s.undoBuildAction());
    exact(d.current().state, text, "account Undo state");
    exact(await open("restored"), text, "reopened format-3 account Undo state");
    if (!busy) {
      await d.action(s => s.exitBuildMode());
      await d.action(s => s.togglePause());
      expect(d.current().state.paused).toBe(false);
      expect(await open("resumed")).toEqual(d.current().state);
    }
  } finally {
    await cleanupPhoneTests();
    engine.session.dispose(); engine.coordinator.dispose();
  }
});

it("cancelled busy blueprint staging writes no game state and leaves its reservation intact", async () => {
  const d = await device(levelFiveClinic());
  await d.action(s => s.enterBuildMode());
  const before = serializeGameState(d.current().state), writes = d.saveWrites();
  await d.action(s => s.remodelBlueprint.begin());
  await d.action(s => s.remodelBlueprint.editRoom(pediatricRoomId));
  expect(d.current().movingRoomInstanceId, d.current().announcement).toBe(pediatricRoomId);
  await d.action(s => s.placeRoom(pediatricTarget.x, pediatricTarget.y));
  expect(d.current().remodelBlueprint.steps).toHaveLength(1);
  await d.action(s => s.remodelBlueprint.cancel());
  exact(d.current().state, before, "cancel never applies a Build command");
  expect(d.saveWrites()).toBe(writes);
  expect(d.current().buildUndoCount).toBe(0);
});

it.each(["Done then Play", "ordinary leave and resume"] as const)("Executive sprite follows MOVE_ROOM while paused, through %s", async pathway => {
  const clock = motion = await motionFixture();
  const state = levelFiveClinic();
  // The second arm enters Build from live play. The controlled clock remains
  // at the same timestamp until both previous and committed poses are sampled.
  const d = await renderedDevice({ ...state, paused: pathway === "Done then Play" }, clock);
  const { game, scene } = d;
  const employee = state.employees.find(row => row.homeRoomInstanceId === executiveRoomId)!;
  const stranger = state.employees.find(row => row.homeRoomInstanceId === pediatricRoomId)!;
  const movedKey = `character:staff:${employee.id}`, unchangedKey = `character:staff:${stranger.id}`;
  const draw = (key: string) => {
    const pose = game.draws.get(key), layout = scene.worldLayout;
    expect(pose, key).toBeDefined();
    return { x: (pose.centerX - layout.originX) / layout.tileSize, y: (pose.baseY - layout.originY) / layout.tileSize,
      sprite: scene.characterGraphics.get(key), pose: pose.pose, direction: pose.direction };
  };
  await clock.advance(0);
  await d.action(s => s.enterBuildMode());
  await clock.advance(0);
  const original = draw(movedKey), unchanged = draw(unchangedKey), room = roomAt(state, executiveRoomId);
  expect(original.pose).toBe("seated");
  expect(original.sprite).toBeTruthy();
  expect(unchanged.sprite).toBeTruthy();
  const target = translated(original, room, executiveTarget), frozenTick = d.current().state.facilityTick;
  const check = (label: string) => {
    const actor = draw(movedKey);
    expect.soft(actor.x, label).toBeCloseTo(target.x, 3);
    expect.soft(actor.y, label).toBeCloseTo(target.y, 3);
    expect.soft(actor.sprite, label).toBe(original.sprite);
    expect.soft(actor.pose, label).toBe(original.pose);
    expect.soft(actor.direction, label).toBe(original.direction);
    expect.soft(draw(unchangedKey), label).toEqual(unchanged);
    expect(d.current().state.facilityTick).toBe(frozenTick);
  };
  const snapshots = scene.characterMotionSnapshots as Map<string, unknown>;
  const clears = vi.spyOn(snapshots, "clear"), deletes = vi.spyOn(snapshots, "delete");
  await clock.frames(8);
  const ordinary = [clears.mock.calls.length, deletes.mock.calls.length];
  clears.mockClear(); deletes.mockClear();
  await move(d.action, d.current, executiveRoomId, executiveTarget);
  expect(d.current().state.employees.find(row => row.id === employee.id)!.location).toEqual(translated(employee.location, room, executiveTarget));
  await clock.advance(0);
  check("paused, before Done");
  clears.mockClear(); deletes.mockClear();
  await clock.frames(8);
  const edited = [clears.mock.calls.length, deletes.mock.calls.length];
  expect(edited, "ordinary paused frames after one publication").toEqual(ordinary);
  console.info(`B019 render invalidation ${pathway}`, { before: ordinary, after: edited, frames: 8 });

  await d.action(s => s.exitBuildMode());
  expect(d.current().buildMode).toBe(false);
  expect(d.current().state.paused).toBe(pathway === "Done then Play");
  await clock.advance(0);
  check("first zero-delta frame after Done");
  if (d.current().state.paused) await d.action(s => s.togglePause());
  expect(d.current().state.paused).toBe(false);
  await clock.advance(1);
  check("first playable frame");
});

it("an ordinary Level 5 play frame does no extra render invalidation after a Move and Undo", async () => {
  const clock = motion = await motionFixture(), before = levelFiveClinic();
  const frames = async (arm: "ordinary" | "moved" | "restored") => {
    const d = await renderedDevice(structuredClone(before), clock);
    await clock.advance(0);
    await d.action(s => s.enterBuildMode());
    if (arm !== "ordinary") {
      await move(d.action, d.current, executiveRoomId, executiveTarget);
      if (arm === "restored") await d.action(s => s.undoBuildAction());
    }
    if (arm !== "moved") exact(d.current().state, serializeGameState(before), "same state before leaving Build");
    await d.action(s => s.exitBuildMode());
    await d.action(s => s.togglePause());
    await clock.advance(0);
    expect(d.current().state.paused).toBe(false);
    const snapshots = d.scene.characterMotionSnapshots as Map<string, unknown>;
    const clear = vi.spyOn(snapshots, "clear"), remove = vi.spyOn(snapshots, "delete");
    const tick = d.current().state.facilityTick, updates = d.game.updates;
    await clock.frames(8);
    expect(d.game.updates - updates, "the native scene must draw every measured frame").toBe(8);
    expect(d.current().state.facilityTick).toBe(tick);
    return [clear.mock.calls.length, remove.mock.calls.length];
  };
  const unchanged = await frames("ordinary"), moved = await frames("moved"), restored = await frames("restored");
  expect(moved).toEqual(unchanged);
  expect(restored).toEqual(unchanged);
  console.info("B019 render invalidation playing", { unchanged, moved, restored, frames: 8 });
});
