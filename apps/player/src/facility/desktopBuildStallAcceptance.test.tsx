import { fingerprint, mountStallClinic, observeBuildWork, saveFingerprint, workerReplies, workerRequests } from "./desktopStallAppTestSupport";
import { act } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  findDeterministicFacilityPath, getBuildExitAccessValidation, getFacilityAccessValidation, getRoomDefinition,
  serializeGameState, type GameState,
} from "@gamify-surgery/game-domain";
import { examRoom } from "../../../../packages/game-domain/tests/paused-command-outage-fixtures";
import { findTestElement, testElementProps } from "../mobile/testDom";
import type { JournalRow } from "../session/localJournal";
import { eastBathId, officeId, ownerScaleClinic, placedRoom, roomCenter, savedDoor, westBathId } from "./desktopLagAcceptanceFixtures";

type Clinic = Awaited<ReturnType<typeof mountStallClinic>>;
const openingSave = { bytes: 417054, sha: "366af55b617fd0a36ee5d182f3b6650a1ec9b5dceb054a062202540b1f854930" };
const upgradedSave = { bytes: 418621, sha: "9bd2d8411e1f445a7fba76534e2293b773624ff6fdfdd0d886a336a5e7510626" };
const rejectedSave = { bytes: 418847, sha: "8ee63299411d68458e81aed0dfa6c4cd14430ab83d9ce280adc73627d4083481" };
const cleanAccess = { valid: true, reason: null, issues: [], unreachableRoomIds: [] };

function affordableClinic() {
  const state = ownerScaleClinic();
  state.cash = 300;
  state.cashCents = 30_000;
  return state;
}

const commands = () => workerRequests().flatMap(request => request.kind === "command" ? [request.command] : []);
const geometry = (state: GameState) => ({ footprints: state.rooms.map(({ upgradeLevel, ...room }) => room), doors: state.doors });
const officeTier = (state: GameState) => state.rooms.find(room => room.id === officeId)?.upgradeLevel;
const journalRows = (calls: [unknown, unknown, unknown, JournalRow[], ...unknown[]][]) => calls.flatMap(([, , , rows]) => rows);

function transitions(rows: JournalRow[]) {
  return rows.flatMap(row => (row.delta?.records ?? []).flatMap(record => {
    if (record.kind !== "transition") return [];
    const { sequence, command } = record.value as { sequence: number; command: { type: string; operationId: string; revertedReceipts?: string[] } };
    return [{ version: row.version, sequence, type: command.type, operationId: command.operationId,
      reverted: command.revertedReceipts ?? [] }];
  }));
}

async function filteredOfficeUpgrade(app: Clinic) {
  await app.env.clickElement(app.env.find(node => node.attributes.id === "build-tab-my"));
  const filter = app.env.find(node => node.attributes.class === "build-owned-filter").childNodes.find(node => node.tagName === "INPUT")!;
  await act(async () => (testElementProps(filter).onChange as (event: unknown) => void)({ target: { checked: true } }));
  const room = app.env.find(node => node.attributes["data-room-instance-id"] === officeId);
  return room.childNodes.find(node => node.attributes.class?.includes("build-owned-upgrade"))!;
}

async function undo(app: Clinic) {
  const button = app.env.find(node => node.tagName === "BUTTON" && node.attributes.class?.includes("build-undo-button") === true);
  await app.env.clickElement(button);
  await app.action(() => {});
  await app.frame();
  return button;
}

async function measureBuild() {
  const seed = affordableClinic();
  const takeWork = observeBuildWork(seed.doors);
  const app = await mountStallClinic(seed);
  const opening = takeWork();
  const initial = app.session.state;
  const playView = app.f.bridge.viewModel;
  const init = workerRequests().find(request => request.kind === "initialize");
  const initReply = workerReplies().find(reply => reply.id === init?.id && reply.kind === "initialized");
  const suppliedPlay = init?.projection?.args[3] !== true && initReply?.kind === "initialized" && !!initReply.projection?.patch;
  const journal = vi.spyOn(app.cache.journal, "append");
  await app.click("Enter Build Mode");
  await app.frame();
  const buildView = app.f.bridge.viewModel;
  const entered = takeWork();
  await app.click("Done / Save");
  await app.frame();
  const firstDone = takeWork();
  const noEdits = app.session.state;

  await app.click("Enter Build Mode");
  const upgradeButton = await filteredOfficeUpgrade(app);
  takeWork();
  await app.env.clickElement(upgradeButton);
  await app.action(() => {});
  await app.frame();
  const upgraded = takeWork();
  const next = app.session.state;
  const tierView = app.f.bridge.viewModel;
  await app.click("Done / Save");
  await app.frame();
  const done = takeWork();
  return { suppliedPlay, opening, entered, firstDone, upgraded, done, initial, noEdits, next, ended: app.session.state,
    playView, buildView, tierView, finalView: app.f.bridge.viewModel, commands: commands(), journal: journalRows(journal.mock.calls) };
}

describe("Build on a paused clinic with a published Play view", () => {
  let result: Awaited<ReturnType<typeof measureBuild>>;
  beforeAll(async () => { result = await measureBuild(); });

  it("uses the worker's Play view with cold main-thread geometry", () => {
    expect(result.suppliedPlay).toBe(true);
    expect(result.opening).toMatchObject({ savedThresholdProofs: 0, layouts: 0, broadProjections: 0 });
    expect(result.initial).toMatchObject({ facilityLevel: 5, paused: true });
    expect([result.initial.rooms.length, result.initial.doors.length]).toEqual([256, 124]);
    expect(result.playView.buildMode).toBe(false);
    expect(result.buildView).toMatchObject({ buildMode: true, buildDoorTool: null });
    expect(result.tierView).toMatchObject({ buildMode: true, buildDoorTool: null });
    expect(result.finalView.buildMode).toBe(false);
  });

  it("enters Build with Doors closed without repeating saved proofs or projecting the clinic", () => {
    const { commits, ...work } = result.entered;
    expect(work, `Build entry (${commits} React commits)`).toEqual({
      savedThresholdProofs: 0, distinctSavedDoors: 0, layouts: 0, broadProjections: 0,
    });
  });

  it("uses the same geometry after the My Rooms tier upgrade", () => {
    expect(geometry(result.next)).toEqual(geometry(result.initial));
    const { commits, ...work } = result.upgraded;
    expect(work, `My Rooms tier change (${commits} React commits)`).toEqual({
      savedThresholdProofs: 0, distinctSavedDoors: 0, layouts: 0, broadProjections: 0,
    });
  });

  it("keeps Done after a tier upgrade from rebuilding the same layout or projecting the clinic", () => {
    expect(result.firstDone).toMatchObject({ savedThresholdProofs: 0, broadProjections: 0 });
    // The first Done may establish the live-route layout. The second sees the same geometry.
    expect(result.firstDone.layouts).toBeLessThanOrEqual(1);
    const { commits, ...work } = result.done;
    expect(work, `Done after tier change (${commits} React commits)`).toEqual({
      savedThresholdProofs: 0, distinctSavedDoors: 0, layouts: 0, broadProjections: 0,
    });
  });

  it("keeps the access result, exact door views, route, cash, one upgrade journal row and canonical bytes", () => {
    const { initial, noEdits, next, ended, playView, buildView, tierView, finalView } = result;
    expect(saveFingerprint(initial)).toEqual(openingSave);
    expect(serializeGameState(noEdits)).toBe(serializeGameState(initial));
    expect(saveFingerprint(next)).toEqual(upgradedSave);
    expect(serializeGameState(ended)).toBe(serializeGameState(next));
    expect(officeTier(initial)).toBe(1);
    expect(officeTier(next)).toBe(2);
    expect(next.cashCents).toBe(initial.cashCents - 30_000);
    expect(next.facilityTick).toBe(initial.facilityTick);
    expect(next.learningHistories).toEqual(initial.learningHistories);
    for (const view of [buildView, tierView, finalView]) expect(view.doors).toEqual(playView.doors);
    expect(getFacilityAccessValidation(initial)).toEqual(cleanAccess);
    expect(getFacilityAccessValidation(next)).toEqual(cleanAccess);
    expect(getBuildExitAccessValidation(next)).toEqual(cleanAccess);
    const route = (state: GameState) => findDeterministicFacilityPath({ x: 35, y: 29 }, { x: 42, y: 25 }, state.rooms, state.doors, getRoomDefinition);
    expect(route(initial).at(-1)).toEqual({ x: 42, y: 25 });
    expect(route(next)).toEqual(route(initial));
    expect(result.commands).toHaveLength(1);
    const { operationId } = result.commands[0]!;
    expect(result.commands[0]).toEqual({ type: "UPGRADE_ROOM", roomId: officeId, operationId });
    expect(next.operationReceipts[operationId]).toEqual({ operationId, commandType: "UPGRADE_ROOM", status: "applied",
      message: "Founder's Office upgraded for $300.", facilityTick: initial.facilityTick });
    expect(result.journal).toHaveLength(1);
    expect(transitions(result.journal)).toEqual([{ version: 2, sequence: 1, type: "UPGRADE_ROOM", operationId, reverted: [] }]);
  });
});

it("preserves a failed stale quote, cash, the next Undo and journal order", async () => {
  const app = await mountStallClinic(affordableClinic());
  const original = app.session.state;
  const journal = vi.spyOn(app.cache.journal, "append");
  await app.click("Enter Build Mode");
  const upgrade = await filteredOfficeUpgrade(app);
  const staleClick = testElementProps(upgrade).onClick as () => void;
  await app.env.clickElement(upgrade);
  await app.action(() => {});
  expect(saveFingerprint(app.session.state)).toEqual(upgradedSave);
  await app.action(staleClick);
  const [accepted, rejected] = commands();
  expect(accepted?.type).toBe("UPGRADE_ROOM");
  expect(rejected?.type).toBe("UPGRADE_ROOM");
  expect(app.session.state.operationReceipts[rejected!.operationId]).toEqual({ operationId: rejected!.operationId,
    commandType: "UPGRADE_ROOM", status: "rejected", message: "There is not enough cash for this upgrade.", facilityTick: original.facilityTick });
  expect(saveFingerprint(app.session.state)).toEqual(rejectedSave);
  expect(app.session.state.cashCents).toBe(0);
  const undoButton = await undo(app);
  expect(officeTier(app.session.state)).toBe(1);
  expect(app.session.state.cashCents).toBe(original.cashCents);
  expect(serializeGameState(app.session.state)).toBe(serializeGameState(original));
  expect(undoButton.attributes.disabled).toBeDefined();
  const rollback = workerRequests().find(request => request.kind === "undo");
  expect(rollback).toBeDefined();
  expect(transitions(journalRows(journal.mock.calls))).toEqual([
    { version: 2, sequence: 1, type: "UPGRADE_ROOM", operationId: accepted!.operationId, reverted: [] },
    { version: 3, sequence: 2, type: "UPGRADE_ROOM", operationId: rejected!.operationId, reverted: [] },
    { version: 4, sequence: 3, type: "UNDO_BUILD", operationId: rollback?.operationId, reverted: [accepted!.operationId, rejected!.operationId] },
  ]);
});

it("updates ordered access warnings after a door edit and room move on a legacy overlap, then undoes both", async () => {
  const seed = ownerScaleClinic();
  const shared = savedDoor(westBathId, "east", 1);
  const north = savedDoor(westBathId, "north", 0);
  const east = savedDoor(eastBathId, "east", 1);
  const overlap = "public.perf.legacy-overlap";
  seed.rooms.unshift(placedRoom(overlap, "room.hallway", 12, 25));
  seed.doors.push(shared, north, east);
  const app = await mountStallClinic(seed);
  const journal = vi.spyOn(app.cache.journal, "append");
  const { f } = app;
  const reason = "A door must connect two adjacent traversable spaces.";
  const repair = `${reason} Reposition or remove this door with the Doors tool.`;
  const northIssue = `Bathroom north wall, section 1 from the west: ${repair}`;
  const eastIssue = `Bathroom east wall, section 2 from the north: ${repair}`;
  const moveIssues = [
    `Examination Room south wall, section 2 from the west: ${repair}`,
    eastIssue,
    "Examination Room needs a reachable door. Move this room or build a hallway beside it, then add doors along the route to the Front Desk.",
  ];

  async function checkLayout(issues: string[], unreachableRoomIds: string[], save: ReturnType<typeof fingerprint>, doorHash: string) {
    expect(saveFingerprint(app.session.state)).toEqual(save);
    expect(fingerprint(JSON.stringify(f.bridge.viewModel.doors)).sha).toBe(doorHash);
    expect(getFacilityAccessValidation(app.session.state)).toEqual({ valid: false, reason: issues[0], issues, unreachableRoomIds });
    expect(f.bridge.viewModel.rooms.filter(room => room.accessProblem).map(room => room.instanceId)).toEqual(unreachableRoomIds);
    await app.click("Done / Save");
    const dialog = findTestElement(app.env.doc.body, node => node.attributes["aria-labelledby"] === "invalid-layout-title");
    const rows = dialog?.childNodes.find(node => node.tagName === "UL")?.childNodes.map(node => node.textContent);
    expect(rows).toEqual(issues);
    expect(f.bridge.viewModel.buildMode).toBe(true);
    await app.click("Continue Renovating");
  }

  const legacySave = { bytes: 417581, sha: "b4125e4910157c822446f3d027cb67eed33aa0efea36e4278d3623c151efa116" };
  const removalSave = { bytes: 418485, sha: "d455a7c389e4f89eb12c53766f4f90c2074973cc3c4884a69d64d5806c0e631b" };
  const legacyDoors = "5e9ff64a474b8bbdf4dd7f2b11de271fb529d2874a982fa0332e81a17d1c4360";
  const removalDoors = "c3f534a52be2e016244ee83ed318fba5d351fafea381a56e5f864a2b01258650";
  await app.click("Enter Build Mode");
  await app.frame();
  expect(f.bridge.viewModel.doors?.find(door => door.instanceId === shared.id)).toMatchObject({
    adjacentRoomInstanceId: overlap, connectionValid: true,
  });
  await checkLayout([northIssue, eastIssue], [], legacySave, legacyDoors);

  await app.revealRoom(westBathId);
  await app.removeTool();
  await app.frame();
  const target = f.scene.getBuildDoorInteractionTargets().find((row: { door?: { instanceId: string } }) => row.door?.instanceId === north.id);
  const { x, y } = target.geometry.center;
  const doorPoint = f.camera.matrixCombined.transformPoint(x, y);
  expect(doorPoint.x).toBeGreaterThan(0);
  expect(doorPoint.x).toBeLessThan(f.scale.width);
  expect(doorPoint.y).toBeGreaterThan(0);
  expect(doorPoint.y).toBeLessThan(f.scale.height);
  await app.action(() => f.click(doorPoint));
  await app.frame();
  expect(app.session.state.doors.some(door => door.id === north.id)).toBe(false);
  await checkLayout([eastIssue], [], removalSave, removalDoors);

  await app.click("Doors");
  await app.revealRoom(examRoom);
  await app.action(() => f.click(roomCenter(f, examRoom)));
  await app.frame();
  await app.click("Move");
  function destination() {
    const { originX, originY, tileSize } = f.scene.layout;
    return { x: originX + 29.5 * tileSize, y: originY + 23.5 * tileSize };
  }
  const { x: offscreenX, y: offscreenY } = destination();
  const camera = f.scene.getCameraPreference();
  await app.action(() => f.scene.applyCamera({ ...camera,
    panX: camera.panX + f.scale.width / 2 - offscreenX, panY: camera.panY + f.scale.height / 2 - offscreenY,
  }));
  await app.frame(190);
  const point = destination();
  expect(point).toEqual({ x: f.scale.width / 2, y: f.scale.height / 2 });
  await app.action(() => f.click(point));
  await app.frame();
  expect(app.session.state.rooms.find(room => room.id === examRoom)).toMatchObject({ x: 29, y: 23 });
  await checkLayout(moveIssues, [examRoom], { bytes: 419092, sha: "2f9738fe92e2f6976ea2689d784421ff328b4608e8d246ffec858eb4cb638ef8" },
    "0b114eaada42120fbaab6b6a76257826c44294be6a503578f2c348b83f49fcd7");

  await undo(app);
  await checkLayout([eastIssue], [], removalSave, removalDoors);
  await undo(app);
  await checkLayout([northIssue, eastIssue], [], legacySave, legacyDoors);
  const [remove, move] = commands();
  const rollbacks = workerRequests().flatMap(request => request.kind === "undo" ? [request.operationId] : []);
  expect(transitions(journalRows(journal.mock.calls))).toEqual([
    { version: 2, sequence: 1, type: "REMOVE_DOOR", operationId: remove?.operationId, reverted: [] },
    { version: 3, sequence: 2, type: "MOVE_ROOM", operationId: move?.operationId, reverted: [] },
    { version: 4, sequence: 3, type: "UNDO_BUILD", operationId: rollbacks[0], reverted: [move?.operationId] },
    { version: 5, sequence: 4, type: "UNDO_BUILD", operationId: rollbacks[1], reverted: [remove?.operationId] },
  ]);
});
