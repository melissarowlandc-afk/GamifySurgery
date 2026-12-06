import type { RoomDefinition } from "@gamify-surgery/balance-config";
import type {
  CardinalDirection,
  DoorState,
  GridPoint,
  PlacedRoom,
  RoomOrientation,
} from "./types";
import {
  getDoorCellsForSpatial,
  getOccupiedTiles,
  getRotatedFootprint,
  isRoomDoorThresholdProofNavigable,
  prepareDoorThresholdOccupants,
  rotateDirection,
  rotateRoomLocalPoint,
} from "./spatial";

const CARDINAL_OFFSET: Record<CardinalDirection, GridPoint> = {
  north: { x: 0, y: -1 },
  east: { x: 1, y: 0 },
  south: { x: 0, y: 1 },
  west: { x: -1, y: 0 },
};

function pointKey(point: GridPoint): string {
  return `${point.x},${point.y}`;
}

function roomNode(roomId: string): string {
  return `room:${roomId}`;
}

function connect(
  adjacency: Map<string, Set<string>>,
  left: string,
  right: string,
): void {
  const leftNeighbors = adjacency.get(left) ?? new Set<string>();
  const rightNeighbors = adjacency.get(right) ?? new Set<string>();
  leftNeighbors.add(right);
  rightNeighbors.add(left);
  adjacency.set(left, leftNeighbors);
  adjacency.set(right, rightNeighbors);
}

function getWallLength(
  room: PlacedRoom,
  definition: RoomDefinition,
  side: CardinalDirection,
): number {
  const footprint = getRotatedFootprint(definition, room.orientation);
  return side === "north" || side === "south"
    ? footprint.width
    : footprint.height;
}

export function getDoorCells(
  door: DoorState,
  room: PlacedRoom,
  definition: RoomDefinition,
): { inside: GridPoint; outside: GridPoint } | null {
  const footprint = getRotatedFootprint(definition, room.orientation);
  const wallLength = getWallLength(room, definition, door.side);
  if (
    !Number.isSafeInteger(door.offset) ||
    door.offset < 0 ||
    door.offset >= wallLength
  ) {
    return null;
  }
  const inside =
    door.side === "north"
      ? { x: room.x + door.offset, y: room.y }
      : door.side === "south"
        ? {
            x: room.x + door.offset,
            y: room.y + footprint.height - 1,
          }
        : door.side === "west"
          ? { x: room.x, y: room.y + door.offset }
          : {
              x: room.x + footprint.width - 1,
              y: room.y + door.offset,
            };
  const direction = CARDINAL_OFFSET[door.side];
  return {
    inside,
    outside: {
      x: inside.x + direction.x,
      y: inside.y + direction.y,
    },
  };
}

/** Keep the same wall cell through a turn. Wall offsets start at the top or
 * left, so turning an edge can reverse the offset order. */
export function rotateRoomDoor(door: DoorState, room: PlacedRoom, definition: RoomDefinition, orientation: RoomOrientation): DoorState {
  if (orientation === room.orientation) return door;
  const turn = ((orientation - room.orientation + 360) % 360) as RoomOrientation;
  const cells = getDoorCells(door, room, definition);
  const side = rotateDirection(door.side, turn);
  if (!cells) return { ...door, side };
  const inside = rotateRoomLocalPoint({ x: cells.inside.x - room.x, y: cells.inside.y - room.y },
    getRotatedFootprint(definition, room.orientation), turn);
  return { ...door, side, offset: side === "north" || side === "south" ? inside.x : inside.y };
}

export function getDefaultDoorOffset(
  room: PlacedRoom,
  definition: RoomDefinition,
  side: CardinalDirection,
): number {
  return Math.floor((getWallLength(room, definition, side) - 1) / 2);
}

export function getRoomContainingPoint(
  point: GridPoint,
  rooms: readonly PlacedRoom[],
  getDefinition: (definitionId: string) => RoomDefinition | null,
  exceptRoomId?: string,
): PlacedRoom | null {
  for (const room of rooms) {
    if (room.id === exceptRoomId) {
      continue;
    }
    const definition = getDefinition(room.roomDefinitionId);
    if (
      definition &&
      getOccupiedTiles(room, definition).some(
        (tile) => tile.x === point.x && tile.y === point.y,
      )
    ) {
      return room;
    }
  }
  return null;
}

function physicalDoorKey(cells: {
  inside: GridPoint;
  outside: GridPoint;
}): string {
  return [pointKey(cells.inside), pointKey(cells.outside)]
    .sort()
    .join("|");
}

function doorForPhysicalThreshold(
  id: string,
  room: PlacedRoom,
  definition: RoomDefinition,
  cells: { inside: GridPoint; outside: GridPoint },
): DoorState | null {
  for (const side of ["north", "east", "south", "west"] as const) {
    for (let offset = 0; offset < getWallLength(room, definition, side); offset += 1) {
      const candidate: DoorState = { id, roomId: room.id, side, offset, exterior: false };
      const candidateCells = getDoorCells(candidate, room, definition);
      if (candidateCells && physicalDoorKey(candidateCells) === physicalDoorKey(cells)) {
        return candidate;
      }
    }
  }
  return null;
}

interface DoorPreviewGeometry {
  byId: ReadonlyMap<string, PlacedRoom>;
  occupants: ReturnType<typeof prepareDoorThresholdOccupants>;
  hasDuplicate: (edge: string, id: string) => boolean;
  hasProofDoor: (edge: string, id: string) => boolean;
}

/** Read a batch of hypothetical doors against the same ordered base geometry.
 * The prospective edge overlays saved edges by ID for both sides' fixture proof. */
export function prepareDoorPlacementPreview(
  rooms: readonly PlacedRoom[],
  doors: readonly DoorState[],
  getDefinition: (id: string) => RoomDefinition | null,
  gridWidth: number,
  gridHeight: number,
  protectedRoomDefinitionIds: ReadonlySet<string>,
) {
  const byId = new Map<string, PlacedRoom>();
  for (const room of rooms) if (!byId.has(room.id)) byId.set(room.id, room);
  // null marks edges with more than one distinct ID. Replacing one still
  // leaves a saved door on that edge, even if a legacy layout has duplicates.
  const edges = new Map<string, string | null>();
  const legacyProofEdges = new Map<string, string | null>();
  for (const door of doors) {
    const room = byId.get(door.roomId);
    const definition = room && getDefinition(room.roomDefinitionId);
    const cells = room && definition && getDoorCellsForSpatial(door, room, definition);
    if (!cells) continue;
    // The authoritative duplicate check accepts integer offsets only. Layout
    // fixture proof also observes physical edges from legacy saved offsets.
    const map = Number.isSafeInteger(door.offset) ? edges : legacyProofEdges;
    const key = physicalDoorKey(cells);
    const prior = map.get(key);
    map.set(key, prior === undefined || prior === door.id ? door.id : null);
  }
  const hasOtherDoor = (map: ReadonlyMap<string, string | null>, edge: string, id: string) => {
    const saved = map.get(edge);
    return saved !== undefined && saved !== id;
  };
  const geometry: DoorPreviewGeometry = {
    byId,
    occupants: prepareDoorThresholdOccupants(rooms, doors, getDefinition),
    hasDuplicate: (edge, id) => hasOtherDoor(edges, edge, id),
    hasProofDoor: (edge, id) => hasOtherDoor(edges, edge, id) || hasOtherDoor(legacyProofEdges, edge, id),
  };
  return {
    room: (id: string) => byId.get(id),
    validate: (door: DoorState) => validateDoorPlacement(
      door, rooms, doors, getDefinition, gridWidth, gridHeight, protectedRoomDefinitionIds, geometry,
    ),
  };
}

function roomsTouchingDoor(cells: NonNullable<ReturnType<typeof getDoorCells>>, rooms: readonly PlacedRoom[],
  getDefinition: (id: string) => RoomDefinition | null, preview?: DoorPreviewGeometry): readonly PlacedRoom[] {
  if (preview) {
    const indices = new Set([...preview.occupants(cells.inside), ...preview.occupants(cells.outside)]);
    return [...indices].sort((a, b) => a - b).map(index => rooms[index]!);
  }
  const touching = rooms.filter((room) => {
    const definition = getDefinition(room.roomDefinitionId);
    return Boolean(
      definition && getOccupiedTiles(room, definition).some((point) =>
        (point.x === cells.inside.x && point.y === cells.inside.y) ||
        (point.x === cells.outside.x && point.y === cells.outside.y),
      ),
    );
  });
  return touching;
}

/** Every clinical room touching a physical opening must accept that threshold. */
export function areDoorThresholdsProofNavigable(
  door: DoorState,
  rooms: readonly PlacedRoom[],
  doors: readonly DoorState[],
  getDefinition: (definitionId: string) => RoomDefinition | null,
  preview?: DoorPreviewGeometry,
  hasPhysicalDoor?: (key: string) => boolean,
): boolean {
  const owner = preview ? preview.byId.get(door.roomId) : rooms.find((room) => room.id === door.roomId);
  const ownerDefinition = owner ? getDefinition(owner.roomDefinitionId) : null;
  const cells = owner && ownerDefinition ? getDoorCells(door, owner, ownerDefinition) : null;
  if (!cells) return false;
  const touching = roomsTouchingDoor(cells, rooms, getDefinition, preview);
  for (const room of touching) {
    const definition = getDefinition(room.roomDefinitionId);
    if (!definition || definition.kind === "hallway") continue;
    const threshold = doorForPhysicalThreshold(door.id, room, definition, cells);
    if (
      !threshold ||
      !isRoomDoorThresholdProofNavigable(
        threshold,
        room,
        definition,
        doors,
        rooms,
        getDefinition,
        hasPhysicalDoor,
      )
    ) return false;
  }
  return touching.some((room) => getDefinition(room.roomDefinitionId)?.kind !== "hallway");
}

export interface DoorPlacementValidation {
  valid: boolean;
  reason: string | null;
  adjacentRoomId: string | null;
}

export function validateDoorPlacement(
  door: DoorState,
  rooms: readonly PlacedRoom[],
  doors: readonly DoorState[],
  getDefinition: (definitionId: string) => RoomDefinition | null,
  gridWidth: number,
  gridHeight: number,
  protectedRoomDefinitionIds: ReadonlySet<string>,
  preview?: DoorPreviewGeometry,
): DoorPlacementValidation {
  const room = preview ? preview.byId.get(door.roomId) : rooms.find((candidate) => candidate.id === door.roomId);
  const definition = room
    ? getDefinition(room.roomDefinitionId)
    : null;
  if (!room || !definition || definition.kind === "hallway") {
    return {
      valid: false,
      reason: "Select a clinical room wall for this door.",
      adjacentRoomId: null,
    };
  }
  const cells = getDoorCells(door, room, definition);
  if (!cells) {
    return {
      valid: false,
      reason: "That door position is not on a valid wall segment.",
      adjacentRoomId: null,
    };
  }
  const effectiveDoors = preview ? doors : [
    ...doors.filter((candidate) => candidate.id !== door.id),
    door,
  ];
  const edge = physicalDoorKey(cells);
  const hasPhysicalDoor = preview ? (key: string) => edge === key || preview.hasProofDoor(key, door.id) : undefined;
  if (
    !isRoomDoorThresholdProofNavigable(
      door,
      room,
      definition,
      effectiveDoors,
      rooms,
      getDefinition,
      hasPhysicalDoor,
    )
  ) {
    return {
      valid: false,
      reason: "That door position conflicts with fixed room furniture.",
      adjacentRoomId: null,
    };
  }
  const duplicatesExistingDoor = preview ? preview.hasDuplicate(edge, door.id) : doors.some((candidate) => {
    if (candidate.id === door.id) {
      return false;
    }
    const candidateRoom = rooms.find(
      (placed) => placed.id === candidate.roomId,
    );
    const candidateDefinition = candidateRoom
      ? getDefinition(candidateRoom.roomDefinitionId)
      : null;
    const candidateCells =
      candidateRoom && candidateDefinition
        ? getDoorCells(candidate, candidateRoom, candidateDefinition)
        : null;
    return (
      candidateCells !== null &&
      physicalDoorKey(candidateCells) === edge
    );
  });
  if (duplicatesExistingDoor) {
    return {
      valid: false,
      reason: "A door already occupies that wall segment.",
      adjacentRoomId: null,
    };
  }
  const outsideFacility =
    cells.outside.x < 0 ||
    cells.outside.y < 0 ||
    cells.outside.x >= gridWidth ||
    cells.outside.y >= gridHeight;
  if (door.exterior) {
    const validPublicEntrance =
      protectedRoomDefinitionIds.has(room.roomDefinitionId) &&
      door.side === "south" &&
      cells.outside.y === gridHeight;
    return {
      valid: validPublicEntrance,
      reason: validPublicEntrance
        ? null
        : "The exterior entrance must open south from the Front Desk to the sidewalk.",
      adjacentRoomId: null,
    };
  }
  if (outsideFacility) {
    return {
      valid: false,
      reason: "Only the designated Front Desk entrance may open outside.",
      adjacentRoomId: null,
    };
  }
  const neighborIndex = preview?.occupants(cells.outside).find(index => rooms[index]!.id !== room.id);
  const adjacentRoom = preview ? neighborIndex === undefined ? null : rooms[neighborIndex]! : getRoomContainingPoint(
    cells.outside,
    rooms,
    getDefinition,
    room.id,
  );
  if (!adjacentRoom) {
    return {
      valid: false,
      reason: "A door must connect two adjacent traversable spaces.",
      adjacentRoomId: null,
    };
  }
  if (!areDoorThresholdsProofNavigable(door, rooms, effectiveDoors, getDefinition, preview, hasPhysicalDoor)) {
    return {
      valid: false,
      reason: "That door position conflicts with fixed furniture in an adjacent room.",
      adjacentRoomId: adjacentRoom.id,
    };
  }
  return {
    valid: true,
    reason: null,
    adjacentRoomId: adjacentRoom.id,
  };
}

export interface FacilityAccessValidation {
  valid: boolean;
  reason: string | null;
  issues: string[];
  unreachableRoomIds: string[];
}

function doorWallLabel(door: Pick<DoorState, "side" | "offset">): string {
  const from = door.side === "north" || door.side === "south" ? "west" : "north";
  return `${door.side} wall, ${Number.isSafeInteger(door.offset) && door.offset >= 0
    ? `section ${door.offset + 1} from the ${from}` : "invalid section"}`;
}

/** Point to an actual legal shared-wall slot, including an upstream bottleneck. */
function getAccessRepairHints(
  rooms: readonly PlacedRoom[],
  doors: readonly DoorState[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  visited: ReadonlySet<string>,
  getDefinition: (definitionId: string) => RoomDefinition | null,
  gridWidth: number,
  gridHeight: number,
  protectedRoomDefinitionIds: ReadonlySet<string>,
): Map<string, string> {
  const components = new Map<string, Set<string>>();
  for (const room of rooms) {
    const start = roomNode(room.id);
    if (visited.has(start) || components.has(start)) continue;
    const component = new Set([start]);
    const queue = [start];
    for (let index = 0; index < queue.length; index += 1) {
      for (const neighbor of adjacency.get(queue[index]!) ?? []) {
        if (!component.has(neighbor)) { component.add(neighbor); queue.push(neighbor); }
      }
    }
    for (const node of component) components.set(node, component);
  }
  const hints = new Map<Set<string>, { priority: number; text: string }>();
  const name = (room: PlacedRoom) => getDefinition(room.roomDefinitionId)?.displayName ?? room.roomDefinitionId;
  let previewId = "door.access-preview";
  while (doors.some(door => door.id === previewId)) previewId += ".next";
  for (const owner of rooms) {
    const definition = getDefinition(owner.roomDefinitionId);
    if (!definition || definition.kind === "hallway") continue;
    for (const side of ["north", "east", "south", "west"] as const) {
      for (let offset = 0; offset < getWallLength(owner, definition, side); offset += 1) {
        const door: DoorState = { id: previewId, roomId: owner.id, side, offset, exterior: false };
        const cells = getDoorCells(door, owner, definition)!;
        const neighbor = getRoomContainingPoint(cells.outside, rooms, getDefinition, owner.id);
        if (!neighbor) continue;
        const ownerComponent = components.get(roomNode(owner.id));
        const neighborComponent = components.get(roomNode(neighbor.id));
        if (ownerComponent === neighborComponent) continue;
        const validation = validateDoorPlacement(door, rooms, doors, getDefinition,
          gridWidth, gridHeight, protectedRoomDefinitionIds);
        if (!validation.valid || validation.adjacentRoomId !== neighbor.id) continue;
        for (const [component, inside, outside] of [
          [ownerComponent, owner, neighbor], [neighborComponent, neighbor, owner],
        ] as const) {
          if (!component) continue;
          const connectsToEntrance = visited.has(roomNode(outside.id));
          const priority = connectsToEntrance ? 0 : 1;
          if ((hints.get(component)?.priority ?? Infinity) <= priority) continue;
          hints.set(component, { priority,
            text: `Add a door between ${name(inside)} and ${name(outside)} on the ${name(owner)} ${doorWallLabel(door)}.${
              connectsToEntrance ? "" : ` Then connect ${name(outside)} to the Front Desk.`}` });
        }
      }
    }
  }
  return new Map([...components].flatMap(([node, component]) => {
    const hint = hints.get(component);
    return hint ? [[node, hint.text]] : [];
  }));
}

export function validateFacilityAccess(
  rooms: readonly PlacedRoom[],
  doors: readonly DoorState[],
  getDefinition: (definitionId: string) => RoomDefinition | null,
  gridWidth: number,
  gridHeight: number,
  protectedRoomDefinitionIds: ReadonlySet<string>,
  onSavedDoor?: (door: DoorState, validation: DoorPlacementValidation) => void,
): FacilityAccessValidation {
  const issues: string[] = [];
  const adjacency = new Map<string, Set<string>>();
  for (const room of rooms) {
    adjacency.set(roomNode(room.id), new Set());
  }

  const validExteriorRoomIds = new Set<string>();
  const preview = doors.length ? prepareDoorPlacementPreview(
    rooms, doors, getDefinition, gridWidth, gridHeight, protectedRoomDefinitionIds,
  ) : null;
  for (const door of doors) {
    const validation = preview!.validate(door);
    onSavedDoor?.(door, validation);
    if (!validation.valid) {
      const owner = rooms.find(room => room.id === door.roomId);
      const name = owner ? getDefinition(owner.roomDefinitionId)?.displayName ?? owner.roomDefinitionId : door.roomId;
      issues.push(`${name} ${doorWallLabel(door)}: ${validation.reason ?? "This door is invalid."} ${door.exterior
        ? "Restore the Front Desk exterior entrance." : "Reposition or remove this door with the Doors tool."}`);
      continue;
    }
    if (door.exterior) {
      validExteriorRoomIds.add(door.roomId);
    } else if (validation.adjacentRoomId) {
      connect(
        adjacency,
        roomNode(door.roomId),
        roomNode(validation.adjacentRoomId),
      );
    }
  }

  // Adjacent hallway pieces are one uninterrupted circulation space.
  const hallways = rooms.filter(
    (room) => getDefinition(room.roomDefinitionId)?.kind === "hallway",
  );
  for (let leftIndex = 0; leftIndex < hallways.length; leftIndex += 1) {
    const left = hallways[leftIndex]!;
    const leftDefinition = getDefinition(left.roomDefinitionId)!;
    const leftTiles = new Set(
      getOccupiedTiles(left, leftDefinition).map(pointKey),
    );
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < hallways.length;
      rightIndex += 1
    ) {
      const right = hallways[rightIndex]!;
      const rightDefinition = getDefinition(right.roomDefinitionId)!;
      const touches = getOccupiedTiles(right, rightDefinition).some(
        (tile) =>
          Object.values(CARDINAL_OFFSET).some((step) =>
            leftTiles.has(
              pointKey({ x: tile.x + step.x, y: tile.y + step.y }),
            ),
          ),
      );
      if (touches) {
        connect(adjacency, roomNode(left.id), roomNode(right.id));
      }
    }
  }

  const starts = rooms
    .filter(
      (room) =>
        protectedRoomDefinitionIds.has(room.roomDefinitionId) &&
        validExteriorRoomIds.has(room.id),
    )
    .map((room) => roomNode(room.id));
  if (starts.length === 0) {
    issues.push("Front Desk requires its exterior entrance.");
  }
  const visited = new Set<string>(starts);
  const queue = [...starts];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const neighbor of adjacency.get(current) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        queue.push(neighbor);
      }
    }
  }

  const unreachableRoomIds = rooms
    .filter(
      (room) =>
        !protectedRoomDefinitionIds.has(room.roomDefinitionId) &&
        !visited.has(roomNode(room.id)),
    )
    .map((room) => room.id);
  const repairHints = unreachableRoomIds.length > 0 && starts.length > 0
    ? getAccessRepairHints(rooms, doors, adjacency, visited, getDefinition,
      gridWidth, gridHeight, protectedRoomDefinitionIds)
    : new Map<string, string>();
  for (const roomId of unreachableRoomIds) {
    const room = rooms.find((candidate) => candidate.id === roomId)!;
    const displayName =
      getDefinition(room.roomDefinitionId)?.displayName ??
      room.roomDefinitionId;
    const hint = repairHints.get(roomNode(roomId)) ?? (starts.length === 0
      ? "Restore the Front Desk exterior entrance first."
      : "Move this room or build a hallway beside it, then add doors along the route to the Front Desk.");
    issues.push(`${displayName} needs a reachable door. ${hint}`);
  }

  const uniqueIssues = [...new Set(issues)];
  return {
    valid: uniqueIssues.length === 0,
    reason: uniqueIssues[0] ?? null,
    issues: uniqueIssues,
    unreachableRoomIds,
  };
}
