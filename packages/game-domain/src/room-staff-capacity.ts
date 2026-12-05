import type { GameState, PlacedRoom } from "./types";

export const STAFF_SLOTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  "staff.receptionist": { "room.front_desk": 1 },
  // One physical desk; M4's role also enforces the single-facility hire maximum.
  "staff.executive": { "room.executive_office": 1 },
  "staff.imaging_technician": {
    "room.ultrasound": 1,
    "room.xray": 1,
    "room.ct": 1,
    "room.mri": 1,
  },
  "staff.periop_nurse": { "room.periop_recovery": 2 },
  "staff.endoscopy_nurse": { "room.endoscopy": 1 },
  "staff.endoscopist": { "room.endoscopy": 1 },
  "staff.phlebotomist": { "room.phlebotomy": 1 },
  "staff.evs_worker": { "room.evs_closet": 1 },
  "staff.glp1_np": { "room.glp1_telehealth_suite": 2 },
  "staff.app": {
    "room.examination": 1,
    "room.minor_procedure": 1,
    "room.pediatric_examination": 1,
    "room.wound_ostomy": 1,
  },
  "staff.surgeon": { "room.surgeon_office": 2 },
  "staff.or_nurse": { "room.ambulatory_or": 1 },
  "staff.laboratory_technician": { "room.laboratory": 1 },
  "staff.radiologist": { "room.reading": 4 },
  "staff.pharmacist": { "room.pharmacy": 1 },
  "staff.repair_person": { "room.maintenance_workshop": 1 },
};

export interface RoomStaffCapacity {
  staffRoleDefinitionId: string;
  builtRoomCount: number;
  capacity: number;
  slotsByRoomInstanceId: Readonly<Record<string, number>>;
}

interface GuidanceAppCapacityScope {
  state: GameState;
  capacity?: RoomStaffCapacity;
}

let guidanceAppCapacity: GuidanceAppCapacityScope | undefined;

/** Guidance installs a fresh scope and restores the previous one in a finally block. */
export function swapGuidanceAppCapacityScope(next: GuidanceAppCapacityScope | undefined): GuidanceAppCapacityScope | undefined {
  const previous = guidanceAppCapacity;
  guidanceAppCapacity = next;
  return previous;
}

export function getScopedGuidanceAppCapacity(state: GameState): RoomStaffCapacity | undefined {
  return guidanceAppCapacity?.state === state ? guidanceAppCapacity.capacity : undefined;
}

export function slotsForRole(roleId: string): Readonly<Record<string, number>> {
  return STAFF_SLOTS[roleId] ?? {};
}

export function eligibleRooms(
  state: GameState,
  roleId: string,
  excludedRoomId?: string,
): PlacedRoom[] {
  const slotDefinitions = slotsForRole(roleId);
  return state.rooms
    .filter((room) => room.id !== excludedRoomId && (slotDefinitions[room.roomDefinitionId] ?? 0) > 0)
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function getRoomStaffCapacity(
  state: GameState,
  staffRoleDefinitionId: string,
): RoomStaffCapacity {
  const scope = staffRoleDefinitionId === "staff.app" && guidanceAppCapacity?.state === state
    ? guidanceAppCapacity : undefined;
  if (scope?.capacity) return scope.capacity;

  const slotDefinitions = slotsForRole(staffRoleDefinitionId);
  const slotsByRoomInstanceId = Object.fromEntries(
    eligibleRooms(state, staffRoleDefinitionId).map((room) => [
      room.id,
      slotDefinitions[room.roomDefinitionId] ?? 0,
    ]),
  );
  const capacity: RoomStaffCapacity = {
    staffRoleDefinitionId,
    builtRoomCount: Object.keys(slotsByRoomInstanceId).length,
    capacity: Object.values(slotsByRoomInstanceId).reduce((total, slots) => total + slots, 0),
    slotsByRoomInstanceId,
  };
  if (scope) scope.capacity = capacity;
  return capacity;
}
