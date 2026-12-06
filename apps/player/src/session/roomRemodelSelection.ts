import { getRoomDefinition, type GameState } from "@gamify-surgery/game-domain";

export function roomRemodelSelectionReason(state: GameState, roomId: string): string | null {
  const room = state.rooms.find(candidate => candidate.id === roomId);
  return room && getRoomDefinition(room.roomDefinitionId) ? null : "That room is no longer available.";
}
