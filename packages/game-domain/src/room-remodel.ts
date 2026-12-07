import { APPROVED_LEVEL4_SUPPORT_NAVIGATION, APPROVED_LEVEL5_SUPPORT_ROUTES, APPROVED_PEDIATRIC_SUPPORT_ROUTES, APPROVED_ROOM_NAVIGATION_CONTRACTS } from "@gamify-surgery/balance-config";
import { getRoomDefinition } from "./selectors";
import { getRoomNavigationAnchor, getRotatedFootprint, isInsideFacility, roomsOverlap, rotateRoomLocalPoint } from "./spatial";
import { findRouteFromDisplacedLocationToRoom } from "./displaced-routing";
import { findLevelFiveSupportExitPath, getLevelFiveSupportRoomAt } from "./level-five-support";
import { getDoorCells, rotateRoomDoor } from "./doors";
import { giftRoomPoint } from "./gift-retail";
import { getLiveRemodelDiagnosticPlans, reconcileDoorRoutes } from "./door-route-repair";
import { withFacilityNavigationScope } from "./facilityNavigation";
import type { DiagnosticOrderPlan, DomainContext, GameState, GridPoint, PlacedRoom, RoomRemodelStep } from "./types";

export interface RemodelValidation {
  valid: boolean;
  reason: string | null;
  invalidRoomIds: string[];
}

export const ROOM_REMODEL_FOUNDER_RETURN = "system.room-remodel.return";
/** Retry only a remodel-created return. Ordinary legacy clock paths are kept
 * byte-identical; a disconnected native doorway can reopen after another edit. */
export function remodelFounderReturnPath(state: GameState, context: DomainContext): GridPoint[] {
  const frontDesk = state.rooms.find(room => room.roomDefinitionId === "room.front_desk");
  const definition = frontDesk && getRoomDefinition(frontDesk.roomDefinitionId, context);
  if (!frontDesk || !definition) return [];
  const start = state.environment.founderLocation, native = getLevelFiveSupportRoomAt(state, start);
  return native ? findLevelFiveSupportExitPath(state, native, start, getRoomNavigationAnchor(frontDesk, definition, "staff"), context)
    : findRouteFromDisplacedLocationToRoom(state, context, start, frontDesk.id);
}

const same = (a: GridPoint, b: GridPoint) => a.x === b.x && a.y === b.y;
const changed = (room: PlacedRoom, step: RoomRemodelStep) => room.x !== step.x || room.y !== step.y || room.orientation !== step.orientation;
const finished = (status: string) => status === "completed" || status === "cancelled";
const retailFinished = (status: string) => finished(status) || status === "abandoned";
function inside(point: GridPoint | null | undefined, room: PlacedRoom, context: DomainContext): boolean {
  const definition = getRoomDefinition(room.roomDefinitionId, context);
  if (!point || !definition) return false;
  const size = getRotatedFootprint(definition, room.orientation);
  // GridPoint is a tile-origin coordinate; native contacts may be fractional
  // (the Executive chair is slightly north of y=0). Ownership follows its
  // tile centre, as the existing native pediatric/inspection navigation does.
  return point.x + .5 >= room.x && point.x + .5 < room.x + size.width && point.y + .5 >= room.y && point.y + .5 < room.y + size.height;
}

function activeDiagnostic(plan: DiagnosticOrderPlan | undefined, room: PlacedRoom, context: DomainContext): boolean {
  return plan?.phases.some(phase => phase.status === "active" && (phase.resource?.roomInstanceId === room.id ||
    ((phase.kind === "patient_departure" || phase.kind === "patient_return") &&
      (inside(phase.forecast?.patientPath?.[0], room, context) || inside(phase.forecast?.patientPath?.at(-1), room, context))))) ?? false;
}

/** The old direct +90 command can turn fixed layouts in legacy idle saves.
 * Live care in those layouts still requires the authored orientation. */
export function roomHasActiveRemodelWork(state: GameState, room: PlacedRoom, context: DomainContext): boolean {
  for (const encounter of Object.values(state.encounters)) {
    if (encounter.lifecycle === "active_action_required" && encounter.assignedRoomInstanceId === room.id) return true;
    const pending = encounter.pendingResult;
    if (pending?.deliveredAtTick === null) {
      const travel = pending.patientTravel;
      if (travel && (travel.originRoomInstanceId === room.id || travel.destinationRoomInstanceId === room.id) &&
          state.facilityTick < travel.returnArrivalTick) return true;
      if (pending.patientRemainsOnsite && encounter.assignedRoomInstanceId === room.id && state.facilityTick < pending.dueTick) return true;
      const offsite = pending.offsiteTravel;
      if (offsite && ((state.facilityTick >= offsite.outboundStartTick && state.facilityTick < offsite.outboundArrivalTick &&
          inside(offsite.outboundPath[0], room, context)) ||
        (state.facilityTick >= offsite.returnStartTick && state.facilityTick < offsite.returnArrivalTick &&
          inside(offsite.returnPath.at(-1), room, context)))) return true;
    }
    if (activeDiagnostic(pending?.diagnosticTiming, room, context) || activeDiagnostic(encounter.terminalTestOrder?.diagnosticTiming, room, context) || activeDiagnostic(encounter.testOnlyContinuation?.diagnosticTiming, room, context) ||
        activeDiagnostic(encounter.stagedResultOrder?.diagnosticTiming, room, context) ||
        encounter.stagedResultOrder?.components.some(component => activeDiagnostic(component.diagnosticTiming, room, context))) return true;
  }
  return state.serviceOperations.some(operation => !finished(operation.status) &&
    (activeDiagnostic(operation.diagnosticTiming, room, context) ||
      (operation.status !== "leaving" && (operation.reservedRoomInstanceIds.includes(room.id) || operation.transitionHeldRoomInstanceIds?.includes(room.id) ||
        operation.periopBedReservation?.roomInstanceId === room.id ||
        (["in_service", "walking_to_service", "walking_between_phases", "discharging"].includes(operation.status) && inside(operation.location, room, context))))));
}

/** Final-layout validation is shared by the reducer and the paused UI preview.
 * Invalid drafts remain editable (including the intermediate overlap in a swap). */
export function validateRoomRemodelPlan(state: GameState, steps: readonly RoomRemodelStep[], context: DomainContext): RemodelValidation {
  const invalid = new Set<string>();
  let reason: string | null = null;
  const reject = (id: string, message: string) => { invalid.add(id); reason ??= message; };
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > state.rooms.length) {
    return { valid: false, reason: "Choose rooms to remodel.", invalidRoomIds: [] };
  }
  const byId = new Map<string, RoomRemodelStep>();
  for (const step of steps) {
    // Commands can outlive a rebase or originate in a restored journal. Reject
    // stale/malformed input before reading a missing definition or orientation.
    if (!step || typeof step.roomId !== "string") {
      reason ??= "Choose a valid room to remodel."; continue;
    }
    if (byId.has(step.roomId)) reject(step.roomId, "Choose each room only once in a remodel plan.");
    byId.set(step.roomId, step);
    const room = state.rooms.find(candidate => candidate.id === step.roomId);
    const definition = room ? getRoomDefinition(room.roomDefinitionId, context) : null;
    if (!room || !definition) { reject(step.roomId, "That room is no longer available."); continue; }
    if (!Number.isSafeInteger(step.x) || !Number.isSafeInteger(step.y) || ![0, 90, 180, 270].includes(step.orientation)) {
      reject(room.id, "Choose a valid grid location and orientation."); continue;
    }
    const approved = APPROVED_ROOM_NAVIGATION_CONTRACTS[room.roomDefinitionId]?.allowedOrientations;
    if (step.orientation !== room.orientation && approved && !approved.some(orientation => orientation === step.orientation))
      reject(room.id, "Choose an approved furniture orientation for this room.");
    if (changed(room, step) && context.balanceRelease.facility.protectedRoomDefinitionIds.includes(room.roomDefinitionId))
      reject(room.id, "The Front Desk and public entrance remain anchored to the sidewalk.");
    const { gridWidth, gridHeight } = context.balanceRelease.facility;
    if (!isInsideFacility({ ...room, ...step }, definition, gridWidth, gridHeight))
      reject(room.id, "The room does not fit inside the facility.");
  }
  const finalRooms = state.rooms.map(room => {
    const step = byId.get(room.id);
    return step ? { ...room, x: step.x, y: step.y, orientation: step.orientation } : room;
  });
  for (let i = 0; i < finalRooms.length; i++) {
    const room = finalRooms[i]!, definition = getRoomDefinition(room.roomDefinitionId, context);
    if (!definition) continue;
    for (let j = i + 1; j < finalRooms.length; j++) {
      const other = finalRooms[j]!, otherDefinition = getRoomDefinition(other.roomDefinitionId, context);
      if (otherDefinition && roomsOverlap(room, definition, other, otherDefinition)) {
        reject(room.id, "The room overlaps an existing room.");
        reject(other.id, "The room overlaps an existing room.");
      }
    }
  }
  return { valid: reason === null, reason, invalidRoomIds: [...invalid].sort() };
}

type CarryPoint = (point: GridPoint, previous?: GridPoint, roomId?: string) => GridPoint;

/** A parked path keeps its existing cursor and destination if a later door
 * edit is needed. Change coordinates here, then repair the final topology
 * separately, without running any of the service or checkout schedulers. */
function carryRoomContents(state: GameState, carry: CarryPoint, touchesEdit: (path: readonly GridPoint[]) => boolean, context: DomainContext): void {
  const pathAt = (path: GridPoint[], index: number) => path.map((point, i) =>
    i >= index ? carry(point, path[i - 1]) : point);
  type Cursor = { path: GridPoint[]; pathIndex: number };
  const carryPosition = (position: GridPoint, cursor?: Cursor | null) =>
    carry(position, cursor?.path[Math.floor(cursor.pathIndex) - 1]);
  const carryCursor = (cursor: Cursor) => {
    if (cursor.path?.length) cursor.path = pathAt(cursor.path, Math.floor(cursor.pathIndex));
  };
  const carryingResources = new Set<NonNullable<DiagnosticOrderPlan["phases"][number]["resource"]>>();
  const carryResource = (resource: DiagnosticOrderPlan["phases"][number]["resource"]) => {
    if (!resource || carryingResources.has(resource)) return;
    carryingResources.add(resource);
    resource.patientAnchor = carry(resource.patientAnchor, undefined, resource.roomInstanceId);
    resource.staffAnchor = carry(resource.staffAnchor, undefined, resource.roomInstanceId);
  };
  const carryLeg = (path: GridPoint[], start: number, speed: number) =>
    pathAt(path, Math.min(path.length - 1, Math.max(0, state.facilityTick - start) * Math.max(speed, 1)));

  for (const row of Object.values(state.encounters)) {
    if (row.patientLocation) row.patientLocation = carryPosition(row.patientLocation, row.patientMovement);
    if (row.patientMovement) carryCursor(row.patientMovement);
    if (row.waitingDestination) {
      row.waitingDestination.location = carry(row.waitingDestination.location, undefined, row.waitingDestination.roomInstanceId ?? undefined);
    }
    const pending = row.pendingResult;
    if (pending?.deliveredAtTick === null) {
      const onsite = pending.patientTravel, offsite = pending.offsiteTravel;
      const travel = onsite ?? offsite;
      if (travel) {
        if (state.facilityTick <= travel.outboundArrivalTick) {
          travel.outboundPath = carryLeg(travel.outboundPath, travel.outboundStartTick, travel.tilesPerTick);
        } else if (onsite && state.facilityTick < onsite.serviceCompletionTick) {
          // The final outbound contact remains the current body during the test.
          onsite.outboundPath = pathAt(onsite.outboundPath, onsite.outboundPath.length - 1);
        }
        if (state.facilityTick <= travel.returnArrivalTick) {
          travel.returnPath = carryLeg(travel.returnPath, onsite?.serviceCompletionTick ?? offsite!.returnStartTick, travel.tilesPerTick);
        }
      }
      const step = row.steps[pending.originatingNodeIndex];
      if (travel && step?.result?.operationId === pending.operationId) {
        const mirror = step.result;
        mirror.patientTravel = pending.patientTravel;
        mirror.offsiteTravel = pending.offsiteTravel;
      }
    }
    const interrupted = row.testOnlyContinuation?.saleInterruptedOffsite;
    if (interrupted) interrupted.returnPath = pathAt(interrupted.returnPath, 0);
  }
  for (const row of [...state.employees, ...(state.departingEmployees ?? [])]) {
    row.location = carryPosition(row.location, row);
    carryCursor(row);
  }
  for (const row of state.serviceOperations) {
    if (row.location) row.location = carryPosition(row.location, row);
    carryCursor(row);
    if (finished(row.status)) continue;
    const bed = row.periopBedReservation;
    if (bed) bed.endpoint = carry(bed.endpoint, undefined, bed.roomInstanceId);
    for (const task of row.periopNurseAttention?.tasks ?? []) {
      if (task.standingPoint && task.completedAtFacilityTick === null) {
        task.standingPoint = carry(task.standingPoint, undefined, bed?.roomInstanceId);
      }
    }
    carryResource(row.diagnosticPhaseWork?.resource ?? null);
    for (const binding of row.diagnosticPhysicalWork?.phaseBindings ?? []) carryResource(binding.resource);
  }
  for (const row of state.retailExternalActors) {
    if (row.location) row.location = carryPosition(row.location, row);
    carryCursor(row);
    const waiting = row.procedureCompanion?.waitingReservation;
    if (waiting) waiting.location = carry(waiting.location, undefined, waiting.roomInstanceId);
  }
  for (const row of state.retailOperations) {
    row.location = carryPosition(row.location, row);
    if (row.returnLocation) row.returnLocation = carry(row.returnLocation);
    if (!retailFinished(row.status)) carryCursor(row);
    else if (row.path[row.pathIndex]) row.path[row.pathIndex] = row.location;
  }
  for (const family of Object.values(state.pediatricFamilies ?? {})) {
    const reservation = family.reservation;
    if (reservation) {
      reservation.childLocation = carry(reservation.childLocation, undefined, reservation.roomInstanceId);
      reservation.parentLocation = carry(reservation.parentLocation, undefined, reservation.roomInstanceId);
    }
    const checkpoint = family.procedureFlow?.parentCheckpoint;
    if (checkpoint) checkpoint.location = carry(checkpoint.location, undefined, checkpoint.roomInstanceId);
    if (family.movement) {
      family.movement.childPath = pathAt(family.movement.childPath, family.movement.pathIndex);
      family.movement.parentPath = pathAt(family.movement.parentPath, family.movement.pathIndex);
    }
  }
  for (const trip of state.patientAmenityTrips ?? []) {
    trip.returnTarget = carry(trip.returnTarget);
    carryCursor(trip);
  }
  const activity = state.environment.founderActivity;
  state.environment.founderLocation = carryPosition(state.environment.founderLocation, activity);
  for (const task of [activity, state.environment.suspendedFounderActivity]) {
    if (!task) continue;
    const oldGoal = task.path.at(-1);
    carryCursor(task);
    const goal = task.path.at(-1);
    if (oldGoal && goal && !same(oldGoal, goal) && task.kind === "walk_to_point" && task.targetId === `map.${oldGoal.x}.${oldGoal.y}`) {
      task.targetId = `map.${goal.x}.${goal.y}`;
    }
  }
  for (const actor of state.levelFive?.inspectionPresentation.actors ?? []) {
    const rebase = actor.phase === "walking" && actor.pathIndex > 0 && touchesEdit(actor.path);
    actor.location = carryPosition(actor.location, actor);
    carryCursor(actor);
    if (rebase) {
      actor.path = [actor.location, ...actor.path.slice(actor.pathIndex + 1)];
      actor.pathIndex = 0;
    }
    const goal = actor.path.at(-1);
    const onSidewalk = goal && goal.y === context.balanceRelease.facility.gridHeight &&
      goal.x >= 0 && goal.x < context.balanceRelease.facility.gridWidth;
    if (actor.phase === "walking" && goal && !onSidewalk && !state.rooms.some(room => inside(goal, room, context))) {
      // An inspector route cannot end beyond the facility's observation floor.
      actor.phase = "stationary"; actor.path = [actor.location]; actor.pathIndex = 0;
      actor.observingUntilFacilityTick = state.facilityTick;
    }
  }
  for (const litter of state.environment.litterItems) litter.location = carry(litter.location, undefined, litter.roomId ?? undefined);

  for (const plan of getLiveRemodelDiagnosticPlans(state)) for (const phase of plan.phases) {
    if (phase.status === "completed" || phase.status === "cancelled") continue;
    carryResource(phase.resource);
    if (phase.forecast.patientPath) phase.forecast.patientPath = pathAt(phase.forecast.patientPath, 0);
    for (const employee of phase.forecast.employeePaths ?? []) employee.path = pathAt(employee.path, 0);
    if (phase.forecast.founderPath) phase.forecast.founderPath = pathAt(phase.forecast.founderPath, 0);
  }
}

/** Mutates a command-owned clone only, after complete validation. Every point
 * is mapped from the original layout, including in a swap. Returns whether
 * the plan included a turn, so the existing event IDs stay stable. */
export function applyRoomRemodel(state: GameState, steps: readonly RoomRemodelStep[], context: DomainContext): boolean {
  const transforms = steps.flatMap(step => {
    const before = state.rooms.find(room => room.id === step.roomId);
    const definition = before && getRoomDefinition(before.roomDefinitionId, context);
    if (!before || !definition || !changed(before, step)) return [];
    const after = { ...before, x: step.x, y: step.y, orientation: step.orientation };
    const turn = ((after.orientation - before.orientation + 360) % 360) as PlacedRoom["orientation"];
    return [{ before: { ...before }, after, definition, turn, oldSize: getRotatedFootprint(definition, before.orientation) }];
  }).sort((a, b) => a.before.id < b.before.id ? -1 : a.before.id > b.before.id ? 1 : 0);
  if (!transforms.length) return false;

  // Use the original doorway for an exact threshold tie. The actor's last
  // waypoint determines which side owns the body at the command.
  const thresholds = transforms.flatMap(transform => state.doors.flatMap(door => {
    if (door.roomId !== transform.before.id) return [];
    const cells = getDoorCells(door, transform.before, transform.definition);
    return cells ? [{ transform, cells }] : [];
  }));
  for (const { before, after, definition } of transforms) {
    const doors = state.doors.filter(door => door.roomId === before.id);
    for (const door of doors) Object.assign(door, rotateRoomDoor(door, before, definition, after.orientation));
    after.doorSide = doors.find(door => !door.exterior)?.side ?? null;
    Object.assign(state.rooms.find(room => room.id === before.id)!, after);
  }

  const authoredCarries = new Map<string, GridPoint>();
  for (const { before, after, definition, turn } of transforms) {
    const remember = (from: GridPoint, to: GridPoint) => {
      const key = `${before.id}:${from.x}:${from.y}`;
      if (!authoredCarries.has(key)) authoredCarries.set(key, to);
    };
    if (turn !== 0) {
      if (before.roomDefinitionId === "room.gift_shop") {
        for (const route of APPROVED_LEVEL5_SUPPORT_ROUTES["room.gift_shop"]) {
          for (const [x, y] of route.logicalPath) {
            const local = { x: x!, y: y! };
            remember(giftRoomPoint(before, local), giftRoomPoint(after, local));
          }
        }
      }
      // Resolve known contacts directly from their authored local coordinates.
      // Subtracting a world position can lose the exact fractional seat key.
      const navigation = definition.navigation;
      if (!navigation) continue;
      const points = [navigation.primaryAnchor, navigation.staffAnchor, navigation.sharedStaffAnchor,
        navigation.patientCareAnchor, navigation.clinicianCareAnchor, ...navigation.waitingAnchors,
        ...(navigation.standingWaitingAnchors ?? []), ...(navigation.endpointOnlyTiles ?? []),
        ...(navigation.careStations ?? []).map(station => station.patientAnchor),
        ...(navigation.companionSeats ?? []).map(seat => seat.anchor)];
      for (const point of points) {
        if (!point) continue;
        const from = rotateRoomLocalPoint(point, definition, before.orientation);
        const to = rotateRoomLocalPoint(point, definition, after.orientation);
        remember({ x: before.x + from.x, y: before.y + from.y }, { x: after.x + to.x, y: after.y + to.y });
      }
      continue;
    }

    // The fixed native rooms use their own exact fractional route knots.
    const supportRoutes = APPROVED_LEVEL5_SUPPORT_ROUTES[before.roomDefinitionId as keyof typeof APPROVED_LEVEL5_SUPPORT_ROUTES] ?? [];
    const contacts = new Set<string>();
    for (const route of supportRoutes) if (!contacts.has(route.targetId)) {
      contacts.add(route.targetId); const p = route.logicalPath.at(-1)!;
      remember({ x: before.x + p[0]!, y: before.y + p[1]! }, { x: after.x + p[0]!, y: after.y + p[1]! });
    }
    for (const route of supportRoutes)
      for (const p of route.logicalPath) remember({ x: before.x + p[0]!, y: before.y + p[1]! }, { x: after.x + p[0]!, y: after.y + p[1]! });
    const support = APPROVED_LEVEL4_SUPPORT_NAVIGATION[before.roomDefinitionId] ?? [];
    const points = support.map(row => [row.standingApproach.x, row.standingApproach.y]);
    points.push(...support.flatMap(row => row.approachPath.map(point => [point.x, point.y])));
    points.push(...((APPROVED_PEDIATRIC_SUPPORT_ROUTES as Record<string, Array<{ walkingPath: number[][] }>>)[before.roomDefinitionId]?.flatMap(route => route.walkingPath) ?? []));
    for (const p of points) remember({ x: before.x + p[0]! - .5, y: before.y + p[1]! - .5 }, { x: after.x + p[0]! - .5, y: after.y + p[1]! - .5 });
  }

  const carry: CarryPoint = (point, previous, roomId) => {
    const doorway = previous && (point.x % 1 === .5 || point.y % 1 === .5) && thresholds.find(({ cells }) => {
      const across = cells.inside.x === cells.outside.x ? "y" : "x";
      const along = across === "x" ? "y" : "x";
      return point[across] === (cells.inside[across] + cells.outside[across]) / 2 &&
        Math.abs(point[along] - cells.inside[along]) <= .5 && previous[across] !== point[across];
    });
    const transform = doorway ? (inside(previous, doorway.transform.before, context) ? doorway.transform : undefined)
      : transforms.find(({ before }) => (roomId === undefined || before.id === roomId) && inside(point, before, context));
    if (!transform) return { ...point };
    const { before, after, turn, oldSize } = transform;
    const authored = authoredCarries.get(`${before.id}:${point.x}:${point.y}`);
    if (authored) return { ...authored };
    const local = rotateRoomLocalPoint({ x: point.x - before.x, y: point.y - before.y }, oldSize, turn);
    return { x: after.x + local.x, y: after.y + local.y };
  };
  const touched = (path: readonly GridPoint[]) => path.some(point =>
    transforms.some(({ before, after }) => inside(point, before, context) || inside(point, after, context)));
  carryRoomContents(state, carry, touched, context);
  withFacilityNavigationScope(() => reconcileDoorRoutes(state, context, true, undefined, true));
  return transforms.some(({ turn }) => turn !== 0);
}
