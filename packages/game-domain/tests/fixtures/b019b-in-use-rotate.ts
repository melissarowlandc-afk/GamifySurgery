import { createLevelFourRoomsQaState } from "../../../../tests/fixtures/level-four-rooms";
import {
  deserializeGameState, getFacilityAccessValidation, getRoomDefinition, PROTOTYPE_DOMAIN_CONTEXT, serializeGameState,
  type GameState, type GridPoint, type PlacedRoom, type RoomOrientation, type ServiceOperationState,
} from "../../src";
import { apply, inside, roomAt, runUntil } from "./b019-in-use-remodel";

export const collectionRoomId = "b019b.collection";
export const collectionDoorId = "b019b.collection.door";
export const collectorId = "b019b.collector";
export const collectionTarget = { x: 30, y: 23, orientation: 270 } as const;

/** A production collection, its assigned worker, and real access on both
 * sides of the planned edit. The turned opening also admits a +90 direct turn. */
export function collectionClinic(mode: "idle" | "working" | "approaching" = "working", turned = false,
  connectedAfter = true) {
  let state = createLevelFourRoomsQaState();
  state = apply(state, { type: "PLACE_ROOM", roomId: collectionRoomId, roomDefinitionId: "room.phlebotomy",
    x: 28, y: turned ? 23 : 24, orientation: turned ? 270 : 0 });
  for (const y of (turned ? [23, 24, 25] : connectedAfter ? [24, 25] : [])) {
    state = apply(state, { type: "PLACE_ROOM", roomId: `b019b.hall.${y}`, roomDefinitionId: "room.hallway", x: turned ? 27 : 32, y });
  }
  state = apply(state, { type: "PLACE_DOOR", doorId: collectionDoorId, roomId: collectionRoomId,
    side: turned ? "west" : "south", offset: turned ? 2 : 1 });
  if (!getFacilityAccessValidation(state).valid) throw new Error("The public collection fixture must open with legal doors.");
  if (mode === "idle") return state;

  state = apply(state, { type: "HIRE_STAFF", staffRoleDefinitionId: "staff.phlebotomist", employeeId: collectorId });
  state = apply(state, { type: "SET_PAUSED", paused: false });
  state = runUntil(state, value => inside(value.employees.find(employee => employee.id === collectorId)?.location,
    roomAt(value, collectionRoomId), PROTOTYPE_DOMAIN_CONTEXT), 120);
  state = apply(state, { type: "START_SERVICE_OPERATION", actorKind: "visitor", incomeLineId: "income.collection" });
  state = runUntil(state, value => {
    const operation = collectionOperation(value);
    return mode === "working" ? operation.status === "in_service"
      : operation.status === "walking_to_service" && !inside(operation.location, roomAt(value, collectionRoomId), PROTOTYPE_DOMAIN_CONTEXT);
  }, 120);
  const operation = collectionOperation(state);
  if (mode === "working" ? operation.status !== "in_service" : operation.status !== "walking_to_service" ||
      inside(operation.location, roomAt(state, collectionRoomId), PROTOTYPE_DOMAIN_CONTEXT)) {
    throw new Error(`Collection fixture did not reach ${mode}: ${operation.status} at minute ${state.facilityTick}.`);
  }
  return deserializeGameState(serializeGameState(apply(state, { type: "SET_PAUSED", paused: true })));
}

export function collectionOperation(state: GameState): ServiceOperationState {
  const work = state.serviceOperations.find(operation => operation.incomeLineId === "income.collection");
  if (!work) throw new Error("The clinic has no accepted collection.");
  return work;
}

/** Independent test oracle. Domain points use tile centers, so the same
 * transform applies to exact contacts and to the two sides of a door edge. */
export function turnedContact(point: GridPoint, from: PlacedRoom, to: GridPoint & { orientation: RoomOrientation }): GridPoint {
  const definition = getRoomDefinition(from.roomDefinitionId)!;
  const sideways = from.orientation === 90 || from.orientation === 270;
  const width = sideways ? definition.height : definition.width;
  const height = sideways ? definition.width : definition.height;
  const x = point.x - from.x, y = point.y - from.y;
  switch ((to.orientation - from.orientation + 360) % 360) {
    case 90: return { x: to.x + height - 1 - y, y: to.y + x };
    case 180: return { x: to.x + width - 1 - x, y: to.y + height - 1 - y };
    case 270: return { x: to.x + y, y: to.y + width - 1 - x };
    default: return { x: to.x + x, y: to.y + y };
  }
}
