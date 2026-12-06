import {
  gameReducer, getRoomDefinition, getRotatedFootprint, PROTOTYPE_DOMAIN_CONTEXT,
  type DomainContext, type GameCommand, type GameState, type GridPoint, type PlacedRoom,
} from "../../src";
import { createLevelFiveStateQaContext, createLevelFiveStateQaState } from "../../../../tests/fixtures/level-five-state";

export const levelFiveContext = createLevelFiveStateQaContext();
export const pediatricRoomId = "room.economy.pediatric";
export const executiveRoomId = "room.qa.level5.executive";
export const pediatricTarget = { x: 26, y: 18 };
export const executiveTarget = { x: 26, y: 19 };
export const levelFiveClinic = () => createLevelFiveStateQaState("integration-running", levelFiveContext);
type CommandInput = { [K in GameCommand["type"]]: Omit<Extract<GameCommand, { type: K }>, "operationId"> }[GameCommand["type"]];

export function apply(state: GameState, input: CommandInput, context = PROTOTYPE_DOMAIN_CONTEXT): GameState {
  const prefix = `b019.setup.${state.facilityTick}.${input.type}`;
  let sequence = 0;
  while (state.operationReceipts[`${prefix}.${sequence}`]) sequence += 1;
  const operationId = `${prefix}.${sequence}`;
  const next = gameReducer(state, { ...input, operationId } as GameCommand, context);
  const receipt = next.operationReceipts[operationId];
  if (receipt?.status !== "applied") throw new Error(`B-019 fixture ${input.type}: ${receipt?.message}`);
  return next;
}

export function runUntil(state: GameState, done: (value: GameState) => boolean, minutes: number, context = PROTOTYPE_DOMAIN_CONTEXT) {
  const limit = state.facilityTick + minutes;
  while (!done(state) && state.facilityTick < limit) {
    state = apply(state, { type: "ADVANCE_TICK",
      advancedAtRealMs: state.createdAtRealMs + (state.facilityTick + 1) * context.balanceRelease.clock.realMillisecondsPerFacilityMinuteAt1x }, context);
  }
  return state;
}

export function roomAt(state: GameState, id: string): PlacedRoom {
  const room = state.rooms.find(candidate => candidate.id === id);
  if (!room) throw new Error(`B-019 fixture has no room ${id}`);
  return room;
}

export function inside(point: GridPoint | null | undefined, room: PlacedRoom, context: DomainContext) {
  const size = getRotatedFootprint(getRoomDefinition(room.roomDefinitionId, context)!, room.orientation);
  // Domain coordinates use tile centers. Fractions can be on either side of a center.
  return !!point && point.x >= room.x - 0.5 && point.x < room.x + size.width - 0.5 &&
    point.y >= room.y - 0.5 && point.y < room.y + size.height - 0.5;
}

export const translated = (point: GridPoint, from: GridPoint, to: GridPoint): GridPoint =>
  ({ x: point.x + (to.x - from.x), y: point.y + (to.y - from.y) });

export function moveCommand(roomId: string, point: GridPoint, operationId = "b019.move"): Extract<GameCommand, { type: "MOVE_ROOM" }> {
  return { type: "MOVE_ROOM", roomId, x: point.x, y: point.y, operationId };
}

export function roomGeometryAt(state: GameState, id: string, target: GridPoint): GameState {
  return { ...state, rooms: state.rooms.map(room => room.id === id ? { ...room, x: target.x, y: target.y } : room) };
}

export function pediatricVisit(state: GameState) {
  const patient = state.serviceOperations.find(op => op.status === "in_service" && op.reservedRoomInstanceIds.includes(pediatricRoomId));
  if (!patient) throw new Error("The public pediatric examination must already be in service.");
  const family = Object.values(state.pediatricFamilies ?? {}).find(row => row.child.kind === "service_visitor" && row.child.id === patient.id);
  const parent = state.retailExternalActors.find(row => row.id === family?.parentActorId);
  const employee = state.employees.find(row => row.homeRoomInstanceId === pediatricRoomId && row.facilityTask?.targetId === patient.id);
  if (!family?.reservation || !parent || !employee) throw new Error("The pediatric examination must have a parent, reserved contacts, and a clinician working.");
  return { patient, family: { ...family, reservation: family.reservation }, parent, employee };
}
