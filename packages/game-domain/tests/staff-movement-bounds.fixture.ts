import { createHash } from "node:crypto";
import { serializeSnapshotState } from "../../../apps/player/src/session/cloud/snapshotNumberRecovery";
import {
  compactGameState,
  createInitialGameState,
  gameReducer,
  getCurrentQuestion,
  getFacilityAccessValidation,
  getRoomDefinition,
  TUTORIAL_ENCOUNTER_ID,
  type GameCommand,
  type GameState,
  type GridPoint,
} from "../src";

export const MEASURED_TICKS = 60;
export const ROTATED_ROOM = "exam.rotated";
export const SHARED_ROOM = "exam.shared";
export const SHARED_DOOR = "door.exam.shared.east";
export const DISPLACED_STAFF = "staff.returning";
export const SHARED_STAFF = "staff.threshold";
export const ROTATED_STAFF = "staff.rotated";
export const CLEARED_TILE = { x: 23, y: 26 };
export const DISPLACED_START = { x: 51, y: 31 };
export const SALE_TILE = { x: 55, y: 27 };
export const SOLD_ROOM = "hall.55.27";

type CommandInput = {
  [Kind in GameCommand["type"]]: Omit<Extract<GameCommand, { type: Kind }>, "operationId">;
}[GameCommand["type"]];

function apply(state: GameState, id: string, input: CommandInput): GameState {
  const operationId = `staff-bounds.${id}`;
  const next = gameReducer(state, { ...input, operationId } as GameCommand);
  const receipt = next.operationReceipts[operationId];
  if (receipt?.status !== "applied") {
    throw new Error(`${id}: ${receipt?.message ?? "missing command receipt"}`);
  }
  return next;
}

export function advanceMinute(state: GameState): GameState {
  const minute = state.facilityTick + 1;
  const next = apply(state, `minute.${minute}`, {
    type: "ADVANCE_TICK",
    advancedAtRealMs: state.createdAtRealMs + minute * 60_000,
  });
  if (next.facilityTick !== minute) throw new Error(`Minute ${minute} did not advance`);
  return next;
}

export function roomById(state: GameState, id: string) {
  const room = state.rooms.find((candidate) => candidate.id === id);
  if (!room) throw new Error(`Missing room ${id}`);
  return room;
}

export function employeeById(state: GameState, id: string) {
  const employee = state.employees.find((candidate) => candidate.id === id);
  if (!employee) throw new Error(`Missing employee ${id}`);
  return employee;
}

function seedReview() {
  let state = createInitialGameState(undefined, {
    campaignId: "campaign.staff-movement-bounds",
    campaignSeed: "staff-movement-bounds",
    createdAtRealMs: 0,
  });
  const encounterId = TUTORIAL_ENCOUNTER_ID;
  for (let minute = 0; minute < 40 && state.encounters[encounterId]?.checkInStatus !== "checked_in"; minute++) {
    state = advanceMinute(state);
  }
  state = apply(state, "open", { type: "OPEN_CHART", encounterId });
  const question = getCurrentQuestion(state, encounterId);
  const answer = question?.node.answerChoices.find((choice) => choice.isCorrect);
  if (!question || !answer) throw new Error("The public tutorial review is unavailable");
  return apply(state, "answer", {
    type: "SUBMIT_ANSWER",
    encounterId,
    decisionNodeId: question.node.id,
    answerChoiceId: answer.id,
    reviewedAtMs: state.facilityTick * 60_000,
  });
}

// These starts model staff stopped while a saved clinic was being remodeled.
// Building, hiring, service work, seat assignment and route recovery use the reducer.
function stand(state: GameState, id: string, location: GridPoint) {
  const employee = employeeById(state, id);
  if (employee.facilityTask) throw new Error(`${id} is already working`);
  Object.assign(employee, {
    location,
    path: [],
    pathIndex: 0,
    lastMovedAtFacilityTick: state.facilityTick,
    nextIdleActionAtFacilityTick: state.facilityTick + MEASURED_TICKS + 1,
  });
}

function format3Bytes(state: GameState) {
  return serializeSnapshotState(compactGameState(state));
}

export function warmClinic() {
  let state = seedReview();
  // Fund a public Level 4 build with the released catalog and a fixed clock.
  state.facilityLevel = 4;
  state.cash = 100_000;
  state.cashCents = 10_000_000;
  state.nextRoutineArrivalTick = Number.MAX_SAFE_INTEGER;
  const place = (roomId: string, roomDefinitionId: string, x: number, y: number, orientation: 0 | 270 = 0) => {
    state = apply(state, roomId, { type: "PLACE_ROOM", roomId, roomDefinitionId, x, y, orientation });
  };
  const door = (
    roomId: string, side: "north" | "south" | "east" | "west", offset: number,
    doorId = `door.${roomId}.${side}`,
  ) => {
    state = apply(state, doorId, { type: "PLACE_DOOR", doorId, roomId, side, offset });
  };
  // Place the long public corridor first, ahead of every staffed room in the save.
  for (let x = 8; x <= 55; x++) place(`hall.${x}.27`, "room.hallway", x, 27);
  for (let y = 24; y <= 26; y++) place(`hall.14.${y}`, "room.hallway", 14, y);
  for (let x = 14; x <= 17; x++) place(`hall.${x}.23`, "room.hallway", x, 23);
  door("room.instance.founder_desk", "north", 0);
  for (const [id, definition, x, y, offset, rotation] of [
    [ROTATED_ROOM, "room.examination", 15, 24, 0, 270],
    [SHARED_ROOM, "room.examination", 21, 25, 0, 0],
    ["exam.returning", "room.examination", 52, 25, 0, 0],
    ["waiting", "room.waiting", 24, 24, 1, 0],
    ["reading", "room.reading", 28, 23, 1, 0],
    ["ultrasound", "room.ultrasound", 39, 24, 2, 0],
    ["xray", "room.xray", 47, 24, 1, 0],
    ["collection", "room.phlebotomy", 42, 25, 0, 0],
  ] as const) {
    place(id, definition, x, y, rotation);
    door(id, "south", offset);
  }
  door(ROTATED_ROOM, "west", 0);
  door(ROTATED_ROOM, "west", 2, "door.exam.rotated.west.lower");
  door(SHARED_ROOM, "east", 0);
  const access = getFacilityAccessValidation(state);
  if (!access.valid) throw new Error(`Synthetic clinic access: ${access.reason}`);
  for (const [employeeId, staffRoleDefinitionId] of [
    [DISPLACED_STAFF, "staff.app"], [ROTATED_STAFF, "staff.app"], [SHARED_STAFF, "staff.app"],
    ["staff.reader", "staff.radiologist"], ["staff.imaging", "staff.imaging_technician"],
    ["staff.xray", "staff.imaging_technician"], ["staff.collection", "staff.phlebotomist"],
    ["staff.desk", "staff.receptionist"],
  ] as const) {
    state = apply(state, employeeId, { type: "HIRE_STAFF", employeeId, staffRoleDefinitionId });
  }
  state = apply(state, "speed", { type: "SET_SIMULATION_SPEED", speed: 4 });
  const openingSha256 = createHash("sha256").update(format3Bytes(state)).digest("hex");
  for (let minute = 0; minute < 36; minute++) {
    if (minute === 28) {
      state = apply(state, "collection.visit", {
        type: "START_SERVICE_OPERATION", incomeLineId: "income.collection", actorKind: "visitor",
      });
    }
    state = advanceMinute(state);
  }
  stand(state, SHARED_STAFF, CLEARED_TILE);
  stand(state, ROTATED_STAFF, { x: 15, y: 26 });
  stand(state, DISPLACED_STAFF, DISPLACED_START);
  return { state, openingSha256 };
}

export const EDITS = ["door removal", "room move", "room rotation", "room sale"] as const;
export type Edit = (typeof EDITS)[number];

export function primeEdit(state: GameState, edit: Edit): GameState {
  const next = structuredClone(state);
  // Rotation carries this door tile to the new east column, outside the
  // previous 2-by-3 footprint. Sale removes the floor under a still-employed APP.
  if (edit === "room rotation") stand(next, ROTATED_STAFF, { x: 15, y: 24 });
  if (edit === "room sale") stand(next, DISPLACED_STAFF, SALE_TILE);
  return advanceMinute(next);
}

export function editClinic(state: GameState, edit: Edit): GameState {
  let next = apply(state, "edit.pause", { type: "SET_PAUSED", paused: true });
  switch (edit) {
    case "door removal":
      next = apply(next, "edit.door", { type: "REMOVE_DOOR", doorId: SHARED_DOOR });
      break;
    case "room move":
      next = apply(next, "edit.move", { type: "MOVE_ROOM", roomId: ROTATED_ROOM, x: 32, y: 24 });
      break;
    case "room rotation":
      next = apply(next, "edit.rotate", { type: "ROTATE_ROOM", roomId: ROTATED_ROOM });
      break;
    case "room sale":
      next = apply(next, "edit.sale", { type: "SELL_ROOM", roomId: SOLD_ROOM });
      break;
  }
  return apply(next, "edit.resume", { type: "SET_PAUSED", paused: false });
}

export function tilesFor(state: GameState, id: string) {
  const room = roomById(state, id);
  return { room, definition: getRoomDefinition(room.roomDefinitionId)! };
}

export function learningBytes(state: GameState) {
  return JSON.stringify([state.learningHistories, state.reviewIntents]);
}

function movementBytes(state: GameState) {
  return JSON.stringify([state.employees, state.departingEmployees ?? []].map((group) =>
    group.map(({ id, homeRoomInstanceId, location, path, pathIndex, lastMovedAtFacilityTick }) =>
      [id, homeRoomInstanceId, location, path, pathIndex, lastMovedAtFacilityTick])));
}

export function fingerprintMinutes(state: GameState, minutes: number, visit?: (state: GameState) => void) {
  const movement = createHash("sha256");
  const receiptsAndEvents = createHash("sha256");
  const format3State = createHash("sha256");
  const fsrsBytes = learningBytes(state);
  for (let i = 0; i < minutes; i++) {
    state = advanceMinute(state);
    visit?.(state);
    if (learningBytes(state) !== fsrsBytes) throw new Error(`FSRS bytes changed at minute ${state.facilityTick}`);
    movement.update(movementBytes(state) + "\n");
    receiptsAndEvents.update(JSON.stringify([state.operationReceipts, state.events]) + "\n");
    format3State.update(format3Bytes(state) + "\n");
  }
  return {
    movement: movement.digest("hex"),
    receiptsAndEvents: receiptsAndEvents.digest("hex"),
    format3State: format3State.digest("hex"),
    fsrs: createHash("sha256").update(fsrsBytes).digest("hex"),
  };
}
