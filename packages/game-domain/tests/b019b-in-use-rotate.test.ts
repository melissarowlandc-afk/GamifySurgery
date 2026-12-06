import { createHash } from "node:crypto";
import { APPROVED_ROOM_NAVIGATION_CONTRACTS } from "@gamify-surgery/balance-config";
import { describe, expect, it } from "vitest";
import { createAppAppointmentsQaState } from "../../../tests/fixtures/app-appointments";
import { createLevelFourRoomsQaState } from "../../../tests/fixtures/level-four-rooms";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint, deserializeGameState,
  exportGameEvidence, gameReducer, getDoorCells, getFacilityAccessValidation, getRoomCareAnchor, getRoomDefinition, getRoomWaitingAnchors,
  importGameEvidence, pathServiceVisitorToOffscreenEndpoint, PROTOTYPE_DOMAIN_CONTEXT as context, serializeGameState,
  validateRoomRemodelPlan, type GameCommand, type GameState, type PlacedRoom, type RoomOrientation,
} from "../src";
import { apply, inside, levelFiveClinic, levelFiveContext, roomAt, runUntil } from "./fixtures/b019-in-use-remodel";
import {
  collectionClinic, collectionDoorId, collectionOperation, collectionRoomId, collectionTarget, collectorId, turnedContact,
} from "./fixtures/b019b-in-use-rotate";
import { routeProblems, travelBound } from "./build-mode-door-remodel.fixture";
import { endoscopyReadyClinic } from "./routine-endoscopy-ready.fixture";

const turn = (roomId: string, rotation: Pick<PlacedRoom, "x" | "y" | "orientation">, operationId = "b019b.plan"):
  Extract<GameCommand, { type: "APPLY_REMODEL_PLAN" }> => ({ type: "APPLY_REMODEL_PLAN", operationId, rooms: [{ roomId, ...rotation }] });
const direct = { type: "ROTATE_ROOM", roomId: collectionRoomId, operationId: "b019b.rotate" } as const;
const collectTurn = turn(collectionRoomId, collectionTarget);
const employee = (state: GameState) => state.employees.find(row => row.id === collectorId)!;

function expectCommit(state: GameState, command: GameCommand, after: GameState) {
  const receipt = after.operationReceipts[command.operationId];
  expect(receipt?.status, `${command.type}: ${receipt?.message}`).toBe("applied");
  expect(receipt?.facilityTick).toBe(state.facilityTick);
  expect(after.facilityTick).toBe(state.facilityTick);
  expect(after.paused).toBe(true);
  return after;
}

function commit(state: GameState, command: GameCommand, ctx = context) {
  const original = serializeGameState(state);
  const after = expectCommit(state, command, gameReducer(state, command, ctx));
  expect(serializeGameState(state) === original, "The committed edit owns its before-image").toBe(true);
  return after;
}

function sameCare(before: GameState, after: GameState) {
  const facts = (state: GameState) => {
    const { location, path, pathIndex, lastMovedAtFacilityTick, ...work } = collectionOperation(state);
    return work;
  };
  expect(facts(after)).toEqual(facts(before));
  expect(employee(after).facilityTask).toEqual(employee(before).facilityTask);
  expect(employee(after).homeRoomInstanceId).toBe(collectionRoomId);
  expect(after.cashCents).toBe(before.cashCents);
  expect(after.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
  expect(after.learningHistories).toEqual(before.learningHistories);
  expect(after.reviewIntents).toEqual(before.reviewIntents);
  expect(after.nextServiceAppointmentTicks).toEqual(before.nextServiceAppointmentTicks);
  expect(after.schedulerPins).toEqual(before.schedulerPins);
  expect(after.randomGeneratorVersion).toBe(before.randomGeneratorVersion);
  expect(after.serviceOperationSequence).toBe(before.serviceOperationSequence);
}

function checkRotatedCollection(before: GameState, after: GameState, target: Pick<PlacedRoom, "x" | "y" | "orientation">) {
  const from = roomAt(before, collectionRoomId), to = roomAt(after, collectionRoomId);
  const definition = getRoomDefinition(from.roomDefinitionId)!;
  const work = collectionOperation(before), done = collectionOperation(after);
  expect(to).toMatchObject(target);
  expect(work.status).toBe("in_service");
  expect(work.phaseEndsAtFacilityTick).toBeGreaterThan(before.facilityTick);
  expect(work.reservedRoomInstanceIds).toEqual([from.id]);
  expect(work.reservedEmployeeIds).toEqual([collectorId]);
  expect(employee(before).facilityTask).toMatchObject({ kind: "perform_service", targetId: work.id });
  expect(work.location).toEqual(getRoomCareAnchor(from, definition, "patient"));
  expect(employee(before).location).toEqual(getRoomCareAnchor(from, definition, "clinician"));
  expect(done.location, "The same collection chair").toEqual(turnedContact(work.location!, from, to));
  expect(done.path[done.pathIndex]).toEqual(done.location);
  expect(employee(after).location, "The same collector stool").toEqual(turnedContact(employee(before).location, from, to));
  expect(employee(after).path.at(-1)).toEqual(employee(after).location);
  sameCare(before, after);
}

function doorImages(before: GameState, after: GameState, doorId: string, expected: { side: string; offset: number }) {
  const door = before.doors.find(row => row.id === doorId)!;
  const from = roomAt(before, door.roomId), to = roomAt(after, door.roomId);
  const definition = getRoomDefinition(from.roomDefinitionId)!;
  const oldCells = getDoorCells(door, from, definition)!;
  const updated = after.doors.find(row => row.id === doorId)!;
  expect(updated).toBeDefined();
  expect.soft(updated).toEqual({ ...door, ...expected });
  const actual = getDoorCells(updated, to, definition);
  const expectedCells = { inside: turnedContact(oldCells.inside, from, to), outside: turnedContact(oldCells.outside, from, to) };
  expect.soft(actual, `Door edge ${doorId} at orientation ${to.orientation}`).toEqual(expectedCells);
}

describe("B-019 Stage B rotates accepted work", () => {
  it("turns a working collection from 270 to 0, then resumes its same work through a replacement opening", () => {
    const before = collectionClinic("working", true), from = roomAt(before, collectionRoomId);
    const after = commit(before, direct);
    checkRotatedCollection(before, after, { x: from.x, y: from.y, orientation: 0 });
    expect(getFacilityAccessValidation(after).unreachableRoomIds).toContain(from.id);
    const blocked = gameReducer(after, { type: "SET_PAUSED", paused: false, operationId: "b019b.blocked" });
    expect(blocked.operationReceipts["b019b.blocked"]).toMatchObject({ status: "rejected", facilityTick: before.facilityTick });
    expect(blocked.operationReceipts["b019b.blocked"]!.message).toContain("Phlebotomy Station");
    expect(blocked.paused).toBe(true);
    sameCare(after, blocked);

    const removed = apply(blocked, { type: "REMOVE_DOOR", doorId: collectionDoorId });
    const repaired = apply(removed, { type: "PLACE_DOOR", doorId: "b019b.replacement", roomId: from.id, side: "west", offset: 0 });
    expect(getFacilityAccessValidation(repaired).valid).toBe(true);
    const playing = apply(repaired, { type: "SET_PAUSED", paused: false });
    expect(playing.facilityTick).toBe(before.facilityTick);
    const accepted = collectionOperation(before);
    const contact = turnedContact(accepted.location!, from, roomAt(playing, from.id));
    const departure = pathServiceVisitorToOffscreenEndpoint(playing, context, contact, accepted.visitorTravel!.offscreenEndpoint);
    const serviceMinutes = accepted.phaseEndsAtFacilityTick! - playing.facilityTick;
    const walkMinutes = Math.ceil((departure.length - 1) / context.balanceRelease.facility.characterTravelTilesPerTick);
    const settled = runUntil(playing, state => collectionOperation(state).status === "completed", serviceMinutes + walkMinutes);
    const work = collectionOperation(settled);
    expect(work.status).toBe("completed");
    expect(settled.serviceIncomeReceipts.filter(receipt => receipt.transactionKey.includes(work.id))).toHaveLength(1);
  });

  it("rotates and translates the occupied collection together on one connected blueprint Apply", () => {
    const working = apply(collectionClinic(), { type: "SET_PAUSED", paused: false });
    const admitted = apply(working, { type: "START_SERVICE_OPERATION", actorKind: "visitor", incomeLineId: "income.collection" });
    const before = apply(admitted, { type: "SET_PAUSED", paused: true });
    const visitors = (state: GameState) => state.serviceOperations.map(({ id, actorId, status, createdAtFacilityTick, waitDeadlineFacilityTick }) =>
      ({ id, actorId, status, createdAtFacilityTick, waitDeadlineFacilityTick }));
    expect(visitors(before).map(work => work.status)).toEqual(["in_service", "arriving"]);
    const original = roomAt(before, collectionRoomId);
    const draft = validateRoomRemodelPlan(before, collectTurn.rooms, context);
    expect(draft.valid, draft.reason ?? "Preview an occupied but legal turn").toBe(true);
    const after = commit(before, collectTurn);
    checkRotatedCollection(before, after, collectionTarget);
    expect(collectionOperation(after).location).not.toEqual(collectionOperation(before).location);
    expect(employee(after).location).not.toEqual(employee(before).location);
    doorImages(before, after, collectionDoorId, { side: "east", offset: 1 });
    expect(getFacilityAccessValidation(after).valid).toBe(true);
    expect(visitors(after)).toEqual(visitors(before));
    expect(after.serviceOperations[1]!.location).toEqual(before.serviceOperations[1]!.location);
    expect(after.rooms.filter(room => room.id !== original.id)).toEqual(before.rooms.filter(room => room.id !== original.id));
    expect(after.environment.founderLocation).toEqual(before.environment.founderLocation);
  });

  it("keeps an approaching visitor outside, then brings the reservation through the rotated door", () => {
    const before = collectionClinic("approaching"), work = collectionOperation(before), room = roomAt(before, collectionRoomId);
    expect(work.status).toBe("walking_to_service");
    expect(work.reservedRoomInstanceIds).toEqual([room.id]);
    expect(inside(work.location, room, context)).toBe(false);
    const goal = turnedContact(work.path.at(-1)!, room, collectionTarget);
    const after = commit(before, collectTurn), carried = collectionOperation(after);
    expect(carried.location).toEqual(work.location);
    expect(carried.path.at(-1)).toEqual(goal);
    sameCare(before, after);
    const playing = apply(after, { type: "SET_PAUSED", paused: false });
    expect(playing.facilityTick).toBe(before.facilityTick);
    const route = collectionOperation(playing).path;
    const rotatedDoor = playing.doors.find(door => door.id === collectionDoorId)!;
    const cells = getDoorCells(rotatedDoor, roomAt(playing, room.id), getRoomDefinition(room.roomDefinitionId)!)!;
    expect(route.some((point, index) => point.x === cells.outside.x && point.y === cells.outside.y &&
      route[index + 1]?.x === cells.inside.x && route[index + 1]?.y === cells.inside.y)).toBe(true);
    let arrived = playing;
    for (let minute = 0; minute < travelBound(playing) && collectionOperation(arrived).status !== "in_service"; minute++) {
      const previous = arrived;
      arrived = runUntil(previous, value => value.facilityTick > previous.facilityTick, 1);
      expect(routeProblems(previous, arrived)).toEqual([]);
    }
    expect(collectionOperation(arrived)).toMatchObject({ id: work.id, location: goal, status: "in_service",
      reservedRoomInstanceIds: work.reservedRoomInstanceIds, reservedEmployeeIds: work.reservedEmployeeIds });
  });

  it("turns an Examination Room with an accepted APP visit without rebinding the patient or provider", () => {
    const roomId = "room.app.0";
    let state = createAppAppointmentsQaState();
    for (const y of [24, 25]) state = apply(state, { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: `b019b.app.hall.${y}`, x: 31, y });
    state = apply(state, { type: "SET_PAUSED", paused: false });
    const visit = (value: GameState) => value.serviceOperations.find(work => work.reservedRoomInstanceIds.includes(roomId))!;
    state = runUntil(state, value => visit(value)?.status === "in_service", 120);
    const before = apply(state, { type: "SET_PAUSED", paused: true }), work = visit(before);
    expect(work.status).toBe("in_service");
    const from = roomAt(before, roomId), target = { x: 29, y: 23, orientation: 270 } as const;
    const provider = before.employees.find(worker => worker.homeRoomInstanceId === roomId)!;
    expect(inside(provider.location, from, context)).toBe(true);
    const after = commit(before, turn(roomId, target));
    const carried = visit(after);
    expect(carried).toMatchObject({ id: work.id, actorId: work.actorId, location: turnedContact(work.location!, from, target),
      status: work.status, phaseIndex: work.phaseIndex, phaseEndsAtFacilityTick: work.phaseEndsAtFacilityTick,
      reservedRoomInstanceIds: work.reservedRoomInstanceIds, reservedEmployeeIds: work.reservedEmployeeIds,
      appAppointmentRevenue: work.appAppointmentRevenue, providerReservation: work.providerReservation });
    expect(after.employees.find(worker => worker.id === provider.id)).toMatchObject({ homeRoomInstanceId: roomId,
      location: turnedContact(provider.location, from, target), facilityTask: provider.facilityTask });
    expect(after.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
    expect(after.cashCents).toBe(before.cashCents);
  });

  it("turns the Endoscopy Room during a real procedure without releasing the retained recovery bed", () => {
    const clinic = endoscopyReadyClinic({ provider: true, appointments: false });
    clinic.advance(48);
    const roomId = "ready.endoscopy", target = { x: 45, y: 12, orientation: 270 } as const;
    const request = apply(clinic.state, { type: "START_SERVICE_OPERATION", actorKind: "visitor", incomeLineId: "income.endoscopy" });
    const service = (value: GameState) => value.serviceOperations.find(work => work.incomeLineId === "income.endoscopy")!;
    const live = runUntil(request, value => service(value).status === "in_service" &&
      service(value).reservedRoomInstanceIds.includes(roomId), 400);
    const before = apply(live, { type: "SET_PAUSED", paused: true }), original = service(before), room = roomAt(before, roomId);
    expect(original.status).toBe("in_service");
    expect(original.reservedRoomInstanceIds).toContain(roomId);
    expect(original.periopBedReservation).toMatchObject({ roomInstanceId: "ready.recovery" });
    expect(inside(original.location, room, context)).toBe(true);
    const after = commit(before, turn(roomId, target)), moved = service(after);
    expect(moved).toMatchObject({ id: original.id, status: original.status, location: turnedContact(original.location!, room, target),
      phaseIndex: original.phaseIndex, phaseEndsAtFacilityTick: original.phaseEndsAtFacilityTick,
      reservedRoomInstanceIds: original.reservedRoomInstanceIds, reservedEmployeeIds: original.reservedEmployeeIds,
      periopBedReservation: original.periopBedReservation, providerReservation: original.providerReservation });
    const insideStaff = before.employees.filter(worker => inside(worker.location, room, context));
    expect(insideStaff.length).toBeGreaterThan(0);
    for (const worker of insideStaff) {
      expect(after.employees.find(row => row.id === worker.id)).toMatchObject({ id: worker.id,
        location: turnedContact(worker.location, room, target), facilityTask: worker.facilityTask });
    }
    expect(after.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
    expect(after.cashCents).toBe(before.cashCents);
  });
});

it("keeps the same Waiting Area chair and an exact fractional body position on its approach", () => {
  const roomId = "b019b.waiting.contact", target = { x: 27, y: 27, orientation: 270 } as const;
  let state = apply(createLevelFourRoomsQaState(), { type: "PLACE_ROOM", roomId, roomDefinitionId: "room.waiting",
    x: target.x, y: target.y, orientation: 0 });
  state = apply(state, { type: "PLACE_DOOR", roomId, doorId: "b019b.waiting.contact.door", side: "north", offset: 2 });
  for (const y of [27, 28]) state = apply(state, { type: "PLACE_ROOM", roomDefinitionId: "room.hallway",
    roomId: `b019b.waiting.contact.hall.${y}`, x: 26, y });
  const from = roomAt(state, roomId), definition = getRoomDefinition(from.roomDefinitionId)!;
  const [chair] = getRoomWaitingAnchors(from, definition);
  const walking = apply(apply(state, { type: "SET_PAUSED", paused: false }), {
    type: "SEAT_FOUNDER_IN_CHAIR", roomInstanceId: roomId, location: chair!,
  });
  const paused = apply(walking, { type: "SET_PAUSED", paused: true });
  const approach = paused.environment.founderActivity!;
  expect(approach.kind).toBe("sit_in_chair");
  expect(approach.path.at(-1)).toEqual(chair);
  const step = approach.path.length - 2, lastAislePoint = approach.path[step]!;
  expect(inside(lastAislePoint, from, context)).toBe(true);
  // The save format permits a body between tile centers. Model a saved sample
  // along the actual last segment to this chair, keeping its reserved endpoint.
  const body = { x: (3 * lastAislePoint.x + chair!.x) / 4, y: (3 * lastAislePoint.y + chair!.y) / 4 };
  expect(Number.isInteger(body.x) && Number.isInteger(body.y)).toBe(false);
  paused.environment.founderLocation = body;
  approach.path = approach.path.map((point, index) => index === step ? body : point);
  approach.pathIndex = step;
  const before = deserializeGameState(serializeGameState(paused));
  expect(before.environment.founderLocation).toEqual(body);
  const after = commit(before, turn(roomId, target));
  const carried = after.environment.founderActivity!;
  expect.soft(after.environment.founderLocation).toEqual(turnedContact(body, from, target));
  const exactChair = turnedContact(chair!, from, target);
  expect(carried.path.at(-1)).toEqual(exactChair);
  expect(getRoomWaitingAnchors(roomAt(after, roomId), definition)[0]).toEqual(exactChair);
  expect(carried).toMatchObject({ kind: "sit_in_chair", explicitSeat: true, workMinutesRemaining: approach.workMinutesRemaining });
});

describe("B-019 Stage B rotated door edges", () => {
  it("reverses both off-center doors on a non-square +90 direct turn and blocks Play until they reconnect", () => {
    const secondDoor = "b019b.collection.second";
    const before = apply(collectionClinic("idle", true), { type: "PLACE_DOOR", doorId: secondDoor, roomId: collectionRoomId,
      side: "west", offset: 0 });
    const from = roomAt(before, collectionRoomId);
    expect(getFacilityAccessValidation(before).valid).toBe(true);
    expect(getRoomDefinition(from.roomDefinitionId)).toMatchObject({ width: 3, height: 2 });
    expect(before.doors.find(door => door.id === collectionDoorId)).toMatchObject({ side: "west", offset: 2 });
    const after = commit(before, direct);
    expect(roomAt(after, from.id)).toMatchObject({ x: from.x, y: from.y, orientation: 0 });
    doorImages(before, after, collectionDoorId, { side: "north", offset: 0 });
    doorImages(before, after, secondDoor, { side: "north", offset: 2 });
    expect(getFacilityAccessValidation(after).unreachableRoomIds).toContain(from.id);
    const play = gameReducer(after, { type: "SET_PAUSED", paused: false, operationId: "b019b.try-play" });
    expect(play.operationReceipts["b019b.try-play"]).toMatchObject({ status: "rejected", facilityTick: after.facilityTick });
    expect(play.paused).toBe(true);
  });

  it("reverses an off-center door at +180 when an existing 90-degree room turns to its approved 270 layout", () => {
    const roomId = "b019b.legacy.wait", doorId = "b019b.legacy.door";
    let state = apply(createLevelFourRoomsQaState(), { type: "PLACE_ROOM", roomId, roomDefinitionId: "room.waiting",
      x: 27, y: 27, orientation: 90 });
    state = apply(state, { type: "PLACE_DOOR", doorId, roomId, side: "north", offset: 2 });
    // A direct placement can still contain a historical orientation within
    // the current Build session. The import migration would turn it to 270.
    const before = state;
    expect(roomAt(before, roomId).orientation).toBe(90);
    expect(getFacilityAccessValidation(before).valid).toBe(true);
    const after = commit(before, turn(roomId, { x: 28, y: 27, orientation: 270 }));
    doorImages(before, after, doorId, { side: "south", offset: 0 });
  });

  it("puts the Waiting Area 270 blueprint door at (39,6) facing the same wall contact", () => {
    const before = levelFiveClinic(), roomId = "room.economy.waiting";
    const door = before.doors.find(row => row.roomId === roomId && !row.exterior)!;
    expect(door).toMatchObject({ side: "north", offset: 2 });
    const after = commit(before, turn(roomId, { x: 39, y: 5, orientation: 270 }), levelFiveContext);
    doorImages(before, after, door.id, { side: "west", offset: 1 });
    expect(getDoorCells(after.doors.find(row => row.id === door.id)!, roomAt(after, roomId), getRoomDefinition("room.waiting")!))
      .toEqual({ inside: { x: 39, y: 6 }, outside: { x: 38, y: 6 } });
  });
});

it.each([true, false])("reopens an occupied turn and restores the exact bytes in format 3 (connected=%s)", connected => {
  const before = collectionClinic("working", false, connected), original = serializeGameState(before);
  const base = createGameEvidenceCheckpoint(before);
  const commitResult = applyGameEvidenceCommand(base, collectTurn, context);
  const after = expectCommit(before, collectTurn, commitResult.state);
  checkRotatedCollection(before, after, collectionTarget);
  expect(getFacilityAccessValidation(after).valid).toBe(connected);
  const rotated = serializeGameState(after);
  const reopen = (checkpoint: ReturnType<typeof createGameEvidenceCheckpoint>) =>
    importGameEvidence(JSON.parse(JSON.stringify(checkpoint.snapshot)), JSON.parse(JSON.stringify(exportGameEvidence(checkpoint))));
  expect(serializeGameState(deserializeGameState(rotated)) === rotated).toBe(true);
  expect(serializeGameState(reopen(commitResult.checkpoint)) === rotated).toBe(true);
  const retry = applyGameEvidenceCommand(commitResult.checkpoint, collectTurn, context);
  expect(retry).toMatchObject({ replayed: true, appendedEvidence: [] });
  expect(serializeGameState(retry.state) === rotated).toBe(true);
  const removed = applyGameEvidenceCommand(commitResult.checkpoint, { type: "REMOVE_DOOR", operationId: "b019b.remove",
    doorId: collectionDoorId }, context);
  expectCommit(after, { type: "REMOVE_DOOR", operationId: "b019b.remove", doorId: collectionDoorId }, removed.state);
  const undoDoor = applyGameEvidenceBuildUndo(removed.checkpoint, after, "b019b.undo-door");
  expect(serializeGameState(reopen(undoDoor.checkpoint)) === rotated).toBe(true);
  const undoTurn = applyGameEvidenceBuildUndo(undoDoor.checkpoint, before, "b019b.undo-turn");
  expect(serializeGameState(undoTurn.state) === original).toBe(true);
  expect(serializeGameState(reopen(undoTurn.checkpoint)) === original).toBe(true);
  expect(undoTurn.appendedEvidence).toContainEqual(expect.objectContaining({ kind: "build-reversion",
    value: expect.objectContaining({ revertedOperationId: collectTurn.operationId, status: "reverted" }) }));
});

describe("B-019 Stage B unchanged build controls", () => {
  it("uses the public catalog to gate each idle template's turn, including fixed and anchored rooms", () => {
    let ready: GameState = { ...createLevelFourRoomsQaState(), facilityLevel: 5 };
    ready = apply(ready, { type: "PLACE_ROOM", roomId: "b019b.prereq.exam", roomDefinitionId: "room.examination", x: 6, y: 4 });
    ready = apply(ready, { type: "PLACE_ROOM", roomId: "b019b.prereq.periop", roomDefinitionId: "room.periop_recovery", x: 10, y: 4 });
    const definitions = context.balanceRelease.facility.roomDefinitions;
    const orientations = definitions.map(({ id }) => [id, APPROVED_ROOM_NAVIGATION_CONTRACTS[id]?.allowedOrientations ?? null] as const)
      .sort(([a], [b]) => a.localeCompare(b, "en"));
    expect(createHash("sha256").update(JSON.stringify(orientations)).digest("hex"),
      "Release 65 approved orientations by room definition").toBe("2652efee7d59ec9bd162b0c3c78baa0b23fd5d380af2fa10dc2f5a869f63ad32");
    const catalog = definitions.filter(definition => APPROVED_ROOM_NAVIGATION_CONTRACTS[definition.id]);
    for (const definition of catalog) {
      const approved = APPROVED_ROOM_NAVIGATION_CONTRACTS[definition.id]!.allowedOrientations;
      const anchored = context.balanceRelease.facility.protectedRoomDefinitionIds.includes(definition.id);
      const id = anchored ? "room.instance.founder_desk" : "b019b.catalog";
      const state = anchored ? ready : apply(ready, { type: "PLACE_ROOM", roomId: id,
        roomDefinitionId: definition.id, x: 16, y: 13, orientation: 0 });
      const { x, y } = roomAt(state, id);
      for (const orientation of [90, 180, 270] as const) {
        const check = validateRoomRemodelPlan(state, [{ roomId: id, x, y, orientation }], context);
        expect(check.valid, `${definition.id} idle at ${orientation}°`).toBe(!anchored && approved.some(turn => turn === orientation));
      }
    }
  });

  it("keeps installed fixed templates fixed with live service reservations in the public clinic", () => {
    const state = levelFiveClinic();
    const live = state.serviceOperations.filter(operation => operation.status === "in_service");
    const fixed = state.rooms.filter(room =>
      APPROVED_ROOM_NAVIGATION_CONTRACTS[room.roomDefinitionId]?.allowedOrientations.length === 1 &&
      live.some(operation => operation.reservedRoomInstanceIds.includes(room.id)));
    expect(fixed.length).toBeGreaterThan(1);
    for (const { id, x, y } of fixed) {
      const target = { x, y, orientation: 270 } as const;
      const command = turn(id, target);
      const idle = { ...state, serviceOperations: [], encounters: {} };
      for (const opening of [idle, state]) {
        const result = gameReducer(opening, command, levelFiveContext);
        expect(result.operationReceipts[command.operationId]?.status, id).toBe("rejected");
        expect(result.rooms).toEqual(opening.rooms);
      }
    }
  });

  it("keeps approved orientation availability for the telehealth suite with its staff member inside", () => {
    const roomId = "b019b.telehealth", id = "b019b.np", definition = getRoomDefinition("room.glp1_telehealth_suite")!;
    const built = apply(createLevelFourRoomsQaState(), { type: "PLACE_ROOM", roomId, roomDefinitionId: definition.id,
      x: 28, y: 24, orientation: 0 });
    const idle = apply(built, { type: "PLACE_DOOR", doorId: "b019b.telehealth.door", roomId, side: "south", offset: 1 });
    const hired = apply(idle, { type: "HIRE_STAFF", staffRoleDefinitionId: "staff.glp1_np", employeeId: id });
    const room = roomAt(idle, roomId);
    const present = (state: GameState) => inside(state.employees.find(worker => worker.id === id)?.location, room, context);
    const ready = runUntil(apply(hired, { type: "SET_PAUSED", paused: false }), present, 120);
    expect(present(ready)).toBe(true);
    const occupied = apply(ready, { type: "SET_PAUSED", paused: true });
    const approved = APPROVED_ROOM_NAVIGATION_CONTRACTS[definition.id]!.allowedOrientations;
    for (const orientation of [90, 180, 270] as const) {
      const steps = turn(roomId, { x: 24, y: 17, orientation }).rooms;
      for (const state of [idle, occupied]) {
        expect(validateRoomRemodelPlan(state, steps, context).valid).toBe(approved.some(turn => turn === orientation));
      }
    }
  });

  it("allows an idle approved turn and a rotated purchase, while malformed and colliding turns are atomic", () => {
    const before = collectionClinic("idle");
    const idle = commit(before, collectTurn);
    expect(roomAt(idle, collectionRoomId)).toMatchObject(collectionTarget);
    expect(getFacilityAccessValidation(idle).valid).toBe(true);
    const purchase = apply(before, { type: "PLACE_ROOM", roomId: "b019b.purchase", roomDefinitionId: "room.phlebotomy",
      x: 12, y: 10, orientation: 270 });
    expect(roomAt(purchase, "b019b.purchase").orientation).toBe(270);
    const front = roomAt(before, "room.instance.founder_desk");
    const invalid = [
      turn(collectionRoomId, { x: 29, y: 23, orientation: 45 as RoomOrientation }, "b019b.malformed"),
      turn(collectionRoomId, { x: front.x, y: front.y, orientation: 270 }, "b019b.collision"),
      turn(front.id, { x: front.x, y: front.y, orientation: 270 }, "b019b.anchored"),
      { type: "ROTATE_ROOM", roomId: front.id, operationId: "b019b.direct-anchored" } as const,
    ];
    for (const command of invalid) {
      const rejected = gameReducer(before, command);
      expect(rejected.operationReceipts[command.operationId]?.status, command.operationId).toBe("rejected");
      expect(rejected.rooms).toEqual(before.rooms);
      expect(rejected.doors).toEqual(before.doors);
      expect(rejected.cashCents).toBe(before.cashCents);
      expect(rejected.facilityTick).toBe(before.facilityTick);
    }
  });
});
