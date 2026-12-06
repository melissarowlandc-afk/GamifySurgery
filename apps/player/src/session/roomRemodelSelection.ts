import { getRoomDefinition, PROTOTYPE_DOMAIN_CONTEXT, roomHasActiveRemodelWork, type GameState, type RoomOrientation } from "@gamify-surgery/game-domain";

/** Translation can carry accepted work. Rotation keeps its existing work gate. */
export function roomRemodelSelectionReason(state: GameState, roomId: string, orientation?: RoomOrientation | "rotate"): string | null {
  const room = state.rooms.find(candidate => candidate.id === roomId);
  if (!room || !getRoomDefinition(room.roomDefinitionId)) return "That room is no longer available.";
  return orientation !== undefined && orientation !== room.orientation && roomHasActiveRemodelWork(state, room, PROTOTYPE_DOMAIN_CONTEXT)
    ? "This room is in use - finish the active work first." : null;
}
