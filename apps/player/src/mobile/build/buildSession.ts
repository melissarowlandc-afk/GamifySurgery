import {
  gameReducer, getDoorRemovalIssue, getRoomDefinition, getRoomInstanceFootprint, PROTOTYPE_DOMAIN_CONTEXT,
  validateDoorPlacement, validateRoomRemodelPlan, rotateDirection,
  type GameCommand, type GameState, type GridPoint, type RoomOrientation,
} from "@gamify-surgery/game-domain";
import { getApprovedPlacementOrientations } from "../../facility/roomVisualLayout";
import type { BuildValidation, DoorRequest, HallwayCell, HallwayPreview } from "./types";
import { getRoomAccessWarning } from "../../ui/roomAccessFeedback";
import { roomRemodelSelectionReason } from "../../session/roomRemodelSelection";

function previewId(state: GameState, prefix: string): string {
  let id = prefix;
  while (state.operationReceipts[id] || state.rooms.some(room => room.id === id)) id += ".next";
  return id;
}

/** Run the real reducer in isolation. Its returned state is never retained or saved. */
function previewCommand(state: GameState, command: GameCommand): { validation: BuildValidation; next: GameState } {
  const next = gameReducer(state, command, PROTOTYPE_DOMAIN_CONTEXT);
  const receipt = next.operationReceipts[command.operationId];
  const valid = receipt?.status === "applied";
  return { next, validation: { valid, reason: valid ? null : receipt?.message ?? "This change is unavailable.",
    cost: valid ? state.cash - next.cash : 0 } };
}

export function previewMobilePlacement(state: GameState, definitionId: string | null, movingId: string | null,
  x: number, y: number, orientation?: RoomOrientation): BuildValidation {
  if (!definitionId) return { valid: false, reason: "Select a room before choosing its location.", cost: 0 };
  if (movingId) {
    const room = state.rooms.find(row => row.id === movingId), definition = room && getRoomDefinition(room.roomDefinitionId);
    if (!room) return { valid: false, reason: "That room does not exist.", cost: 0 };
    if (!definition || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return { valid: false, reason: "Choose a valid grid location.", cost: 0 };
    const reason = roomRemodelSelectionReason(state, movingId, orientation);
    if (reason) return { valid: false, reason, cost: 0 };
    const step = { roomId: movingId, x, y, orientation: orientation ?? room.orientation };
    const validation = validateRoomRemodelPlan(state, [step], PROTOTYPE_DOMAIN_CONTEXT);
    if (!validation.valid) return { valid: false, reason: validation.reason, cost: 0 };
    // Drag previews need only final geometry/access, never a full state clone,
    // occupant transform or route-repair pass on every pointer movement.
    const turn = ((step.orientation - room.orientation + 360) % 360) as RoomOrientation;
    const candidate = { ...state,
      rooms: state.rooms.map(row => row.id === movingId ? { ...row, x, y, orientation: step.orientation } : row),
      doors: state.doors.map(door => door.roomId === movingId ? { ...door, side: rotateDirection(door.side, turn) } : door) };
    const warning = getRoomAccessWarning(candidate, movingId);
    return { valid: true, reason: null, cost: 0, ...(warning ? { warning } : {}) };
  }
  const operationId = previewId(state, "mobile.preview.placement");
  const preview = previewCommand(state,
    { type: "PLACE_ROOM", operationId, roomId: previewId(state, "room.mobile.preview"), roomDefinitionId: definitionId,
      x, y, orientation: getApprovedPlacementOrientations(definitionId).includes(orientation ?? 0) ? orientation ?? 0 : 0 });
  const roomId = movingId ?? previewId(state, "room.mobile.preview");
  const warning = preview.validation.valid ? getRoomAccessWarning(preview.next, roomId) : null;
  return warning ? { ...preview.validation, warning } : preview.validation;
}

/** Desktop's visual per-cell gate, then the identical PLACE_ROOM reducer/cost gate.
 * Existing hallway cells are crossed for free; any other invalid cell stops the stroke.
 */
export function previewMobileHallway(state: GameState, points: readonly GridPoint[]): HallwayPreview {
  const cells: HallwayCell[] = [];
  const buildCells: GridPoint[] = [];
  const visited = new Set<string>();
  let working = state;
  let reason: string | null = null;
  const facility = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility;
  for (const point of points) {
    const key = `${point.x}:${point.y}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const occupying = working.rooms.find(room => {
      const size = getRoomInstanceFootprint(working, room.id);
      return size && point.x >= room.x && point.y >= room.y && point.x < room.x + size.width && point.y < room.y + size.height;
    });
    if (occupying && getRoomDefinition(occupying.roomDefinitionId)?.kind === "hallway") {
      cells.push({ ...point, status: "existing" }); continue;
    }
    if (!Number.isInteger(point.x) || !Number.isInteger(point.y) || point.x < 0 || point.y < 0 ||
      point.x >= facility.gridWidth || point.y >= facility.gridHeight || occupying) {
      reason = occupying ? "The room overlaps an existing room." : "The room does not fit inside the facility.";
      cells.push({ ...point, status: "blocked" }); break;
    }
    const operationId = previewId(working, "mobile.preview.hallway");
    const preview = previewCommand(working, { type: "PLACE_ROOM", operationId,
      roomId: previewId(working, "room.mobile.preview.hallway"), roomDefinitionId: "room.hallway", x: point.x, y: point.y, orientation: 0 });
    if (!preview.validation.valid) {
      reason = preview.validation.reason; cells.push({ ...point, status: "blocked" }); break;
    }
    working = preview.next;
    cells.push({ ...point, status: "build" }); buildCells.push({ x: point.x, y: point.y });
  }
  return { cells, buildCells, cost: state.cash - working.cash, reason };
}

export function previewMobileDoor(state: GameState, request: DoorRequest): BuildValidation {
  if (request.kind === "remove") {
    const reason = getDoorRemovalIssue(state, request.doorId);
    return { valid: reason === null, reason, cost: 0 };
  }
  // PLACE_DOOR delegates all wall-section rules to this same pure validator.
  const facility = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility;
  const validation = validateDoorPlacement({ id: "door.mobile.preview", roomId: request.roomId,
    side: request.side, offset: request.offset, exterior: false }, state.rooms, state.doors,
  getRoomDefinition, facility.gridWidth, facility.gridHeight, new Set(facility.protectedRoomDefinitionIds));
  return { valid: validation.valid, reason: validation.reason, cost: 0 };
}
