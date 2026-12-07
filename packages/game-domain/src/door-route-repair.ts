import { APPROVED_LEVEL4_SUPPORT_NAVIGATION, APPROVED_LEVEL5_SUPPORT_ROUTES } from "@gamify-surgery/balance-config";
import { findCareAwareFacilityPath, isProtectedCareRoom } from "./care-room-access";
import { cloneCommandState } from "./commandStateClone";
import { PROTOTYPE_DOMAIN_CONTEXT } from "./context";
import { getDiagnosticOrderPlans } from "./diagnostic-timing";
import { findRouteFromDisplacedLocationToPoint } from "./displaced-routing";
import { getDoorCells } from "./doors";
import { facilityDefinitionReader, withFacilityNavigationScope } from "./facilityNavigation";
import { giftContactAtLocation, giftContactPath, giftNativeExitPath } from "./gift-retail";
import { findLevelFiveSupportExitPath, findLevelFiveSupportPath, getLevelFiveSupportExitDoorId,
  getLevelFiveSupportRoomAt, getLevelFiveSupportTarget } from "./level-five-support";
import { pathToPediatricSupport, pediatricSupportLocation, planPediatricPair } from "./pediatric-family";
import { getFacilityAccessValidation, getRoomDefinition } from "./selectors";
import { ROOM_REMODEL_FOUNDER_RETURN } from "./room-remodel";
import { getOccupiedTiles, reachableFacilityRooms } from "./spatial";
import type { DiagnosticOrderPlan, DomainEvent, DoorState, DomainContext, GameState, GridPoint, PendingResult, PlacedRoom } from "./types";

type DoorCells = NonNullable<ReturnType<typeof getDoorCells>>;
type Room = { room: PlacedRoom; hallway: boolean };
type RouteCursor = { path: GridPoint[]; pathIndex: number };
const same = (a: GridPoint | undefined, b: GridPoint | undefined) => !!a && !!b && a.x === b.x && a.y === b.y;
const tileKey = ({ x, y }: GridPoint) => `${Math.round(x)},${Math.round(y)}`;
const roomPair = (a: Room, b: Room) => JSON.stringify([a.room.id, b.room.id].sort());

function publicEntrance(state: GameState, context: DomainContext): DoorCells | null {
  const door = state.doors.find(row => row.exterior);
  const room = door && state.rooms.find(row => row.id === door.roomId);
  const definition = room && getRoomDefinition(room.roomDefinitionId, context);
  return door && room && definition ? getDoorCells(door, room, definition) : null;
}

// Native furniture routes use fractional knots on either side of the same
// wall. Test the intersection with the opening, including ordinary tile steps.
function crossesOpening(from: GridPoint, to: GridPoint, { inside, outside }: DoorCells): boolean {
  const across = inside.x === outside.x ? "y" : "x";
  const along = across === "x" ? "y" : "x";
  if (from[across] === to[across]) return false;
  const t = ((inside[across] + outside[across]) / 2 - from[across]) / (to[across] - from[across]);
  return t >= 0 && t <= 1 && Math.abs(from[along] + t * (to[along] - from[along]) - inside[along]) <= .5;
}

function doorGeometry(state: GameState, context: DomainContext, removed?: DoorState, remodel = false) {
  const tiles = new Map<string, Room>();
  for (const room of state.rooms) {
    const definition = getRoomDefinition(room.roomDefinitionId, context);
    if (!definition) continue;
    const owner = { room, hallway: definition.kind === "hallway" };
    for (const tile of getOccupiedTiles(room, definition)) tiles.set(tileKey(tile), owner);
  }
  const cellsFor = (door: DoorState) => {
    const room = state.rooms.find(row => row.id === door.roomId);
    const definition = room && getRoomDefinition(room.roomDefinitionId, context);
    return definition ? getDoorCells(door, room!, definition) : null;
  };
  const openings = new Map<string, DoorCells[]>();
  const connectedDoorIds = new Set<string>();
  for (const door of state.doors) {
    if (door.exterior) continue;
    const cells = cellsFor(door);
    const inside = cells && tiles.get(tileKey(cells.inside)), outside = cells && tiles.get(tileKey(cells.outside));
    if (!cells || !inside || !outside) continue;
    connectedDoorIds.add(door.id);
    const key = roomPair(inside, outside);
    const existing = openings.get(key);
    if (existing) existing.push(cells);
    else openings.set(key, [cells]);
  }
  const closed = removed && cellsFor(removed);
  const entrance = remodel ? publicEntrance(state, context) : null;
  const roomAt = (point: GridPoint) => tiles.get(tileKey(point));
  function blockedEdge(from: GridPoint, to: GridPoint, allowed: ReadonlySet<string>): Room | undefined {
    // Sample each tile interval of the actual segment. A translated waypoint
    // can leave a gap across an old footprint even when both ends have floor.
    const cuts = [0, 1];
    for (const axis of ["x", "y"] as const) {
      const delta = to[axis] - from[axis];
      const limit = axis === "x" ? context.balanceRelease.facility.gridWidth : context.balanceRelease.facility.gridHeight;
      const low = Math.min(from[axis], to[axis]), high = Math.max(from[axis], to[axis]);
      for (let line = Math.max(-.5, Math.floor(low + .5) + .5); line < high && line < limit; line += 1) {
        cuts.push((line - from[axis]) / delta);
      }
    }
    cuts.sort((a, b) => a - b);
    let a = roomAt(from);
    for (let i = 1; i <= cuts.length; i++) {
      const t = i === cuts.length ? 1 : (cuts[i - 1]! + cuts[i]!) / 2;
      const b = roomAt({ x: from.x + t * (to.x - from.x), y: from.y + t * (to.y - from.y) });
      if (a === b) continue;
      if (b && isProtectedCareRoom(b.room) && !allowed.has(b.room.id)) return b;
      if (!a || !b) {
        const indoor = a ?? b;
        if (indoor && !(entrance && roomAt(entrance.inside) === indoor && crossesOpening(from, to, entrance))) return indoor;
      } else if (!(a.hallway && b.hallway) && !openings.get(roomPair(a, b))?.some(cells => crossesOpening(from, to, cells))) {
        return b.hallway ? a : b;
      }
      a = b;
    }
    return undefined;
  }
  function blockedRoom(path: readonly GridPoint[], index: number, at?: GridPoint | null, onlyRemoved = false,
    permitted: readonly string[] = []): PlacedRoom | undefined {
    let from = at ?? path[index];
    const goal = path.at(-1);
    const allowed = remodel && from && goal
      ? new Set([...permitted, roomAt(from)?.room.id ?? "", roomAt(goal)?.room.id ?? ""]) : null;
    for (let i = index + 1; from && i < path.length; i++) {
      const to = path[i]!;
      const a = roomAt(from), b = roomAt(to);
      if (allowed) {
        const blocked = blockedEdge(from, to, allowed);
        if (blocked) return goal && roomAt(goal) && !roomAt(goal)!.hallway ? roomAt(goal)!.room : blocked.room;
      } else if (a && b && a !== b && !(a.hallway && b.hallway) &&
        (!onlyRemoved || closed && crossesOpening(from, to, closed)) &&
        !openings.get(roomPair(a, b))?.some(cells => crossesOpening(from!, to, cells))) {
        return (b.hallway ? a : b).room;
      }
      from = to;
    }
    return undefined;
  }
  function doorUsedBy(roomId: string, path: readonly GridPoint[]) {
    return state.doors.find(door => {
      if (door.roomId !== roomId) return false;
      const cells = cellsFor(door);
      return cells && path.some((to, index) => index > 0 && crossesOpening(path[index - 1]!, to, cells));
    })?.id;
  }
  return { roomAt, blockedRoom, doorUsedBy, connectedDoorIds };
}

/** All live copies need the same geometry, including mirrors used by chart
 * steps and by staged orders. Completed orders remain historical records. */
export function getLiveRemodelDiagnosticPlans(state: GameState): Set<DiagnosticOrderPlan> {
  const liveIds = new Set(getDiagnosticOrderPlans(state).filter(plan =>
    plan.phases.some(phase => phase.status !== "completed" && phase.status !== "cancelled")).map(plan => plan.orderId));
  const plans = new Set<DiagnosticOrderPlan>();
  const add = (plan: DiagnosticOrderPlan | undefined) => {
    if (plan && liveIds.has(plan.orderId)) plans.add(plan);
  };
  for (const operation of state.serviceOperations) add(operation.diagnosticTiming);
  for (const encounter of Object.values(state.encounters)) {
    const staged = encounter.stagedResultOrder;
    add(encounter.pendingResult?.diagnosticTiming);
    add(encounter.terminalTestOrder?.diagnosticTiming);
    add(encounter.testOnlyContinuation?.diagnosticTiming);
    add(staged?.diagnosticTiming);
    add(staged?.remainder.diagnosticTiming);
    for (const component of staged?.components ?? []) add(component.diagnosticTiming);
    for (const step of encounter.steps) add(step.result?.diagnosticTiming);
  }
  return plans;
}

/** The quoted work clock can move later if a detour needs more travel time. */
export function deferPendingForTravelDelay(pending: PendingResult, delay: number, thresholdTick: number): void {
  if (delay <= 0) return;
  pending.dueTick += delay;
  pending.durationTicks += delay;
  pending.timingPhases = pending.timingPhases?.map(phase => phase.startsAtTick >= thresholdTick
    ? { ...phase, startsAtTick: phase.startsAtTick + delay, endsAtTick: phase.endsAtTick + delay }
    : phase);
  const onsite = pending.onsiteReturn;
  if (onsite?.serviceCompletedAtTick != null && onsite.serviceCompletedAtTick >= thresholdTick) {
    onsite.serviceCompletedAtTick += delay;
  }
}

/** A door edit owns its command clone. Failed replans retain their original
 * endpoints and cursors while paused, so a later edit or a reload can retry
 * without a second copy of the itinerary or a persisted remodel flag. */
export function reconcileDoorRoutes(state: GameState, context: DomainContext, repair: boolean, removed?: DoorState, remodel = false): string[] {
  const live = doorGeometry(state, context, removed, remodel);
  const blockedByEdit = (path: readonly GridPoint[], index: number, at?: GridPoint | null, permitted?: readonly string[]) =>
    live.blockedRoom(path, index, at, removed !== undefined, permitted);
  const blockedRooms = new Set<string>();
  const doorIds = remodel ? live.connectedDoorIds : new Set(state.doors.map(door => door.id));

  function replan(remaining: GridPoint[], permitted: readonly string[] = []): GridPoint[] {
    // Keep the original public entrance and any offscreen lead-in/lead-out.
    // A door edit cannot change the visitor's frozen sidewalk destination.
    const entrance = remodel ? publicEntrance(state, context) : null;
    const first = remodel
      ? Math.max(0, !live.roomAt(remaining[0]!) && entrance ? remaining.findIndex(point => same(point, entrance.inside)) : 0)
      : remaining.findIndex(point => live.roomAt(point));
    let last = remaining.length - 1;
    if (remodel) {
      if (!live.roomAt(remaining[last]!) && entrance) {
        let exit = last;
        while (exit > first && !same(remaining[exit], entrance.inside)) exit--;
        if (same(remaining[exit], entrance.inside)) last = exit;
      }
    } else while (last > first && !live.roomAt(remaining[last]!)) last--;
    if (first < 0 || last < first || !remodel && last === first) return [];
    const from = remaining[first]!, to = remaining[last]!;
    const fromRoom = live.roomAt(from)?.room, toRoom = live.roomAt(to)?.room;
    const allowed = new Set(remodel ? [fromRoom?.id, toRoom?.id, ...permitted].filter((id): id is string => !!id) : remaining.flatMap(point => {
      const room = live.roomAt(point)?.room;
      return room ? [room.id] : [];
    }));
    const ordinary = (start: GridPoint, goal: GridPoint) => findCareAwareFacilityPath(state, context, start, goal, allowed);
    const start = (goal: GridPoint) => {
      const native = getLevelFiveSupportRoomAt(state, from);
      if (fromRoom?.roomDefinitionId === "room.gift_shop") {
        return giftNativeExitPath(state, fromRoom, from, outside => ordinary(outside, goal));
      }
      if (native) return findLevelFiveSupportExitPath(state, native, from, goal, context, allowed);
      return (!remodel || fromRoom) && Number.isInteger(from.x) && Number.isInteger(from.y) ? ordinary(from, goal)
        : findRouteFromDisplacedLocationToPoint(state, context, from, goal, allowed);
    };
    let path: GridPoint[] = [];
    if (toRoom) {
      const gift = toRoom.roomDefinitionId === "room.gift_shop" && giftContactAtLocation(toRoom, to);
      const support = APPROVED_LEVEL5_SUPPORT_ROUTES[toRoom.roomDefinitionId as keyof typeof APPROVED_LEVEL5_SUPPORT_ROUTES]
        ?.find(row => same(getLevelFiveSupportTarget(toRoom, row.targetId) ?? undefined, to));
      const pediatric = APPROVED_LEVEL4_SUPPORT_NAVIGATION[toRoom.roomDefinitionId]
        ?.find(row => same(pediatricSupportLocation(toRoom, row.id) ?? undefined, to));
      if (gift) path = giftContactPath(state, toRoom, gift, from, start)?.path ?? [];
      else if (support) path = findLevelFiveSupportPath(state, toRoom, support.targetId, from, context)?.path ?? [];
      else if (pediatric) path = pathToPediatricSupport(state, context, from, toRoom, pediatric.id);
    }
    if (!path.length) path = start(to);
    if (!path.length && (remodel || !Number.isInteger(to.x) || !Number.isInteger(to.y))) {
      path = findRouteFromDisplacedLocationToPoint(state, context, to, from, allowed).reverse();
    }
    if (!same(path[0], from) || !same(path.at(-1), to)) return [];
    const result = [...remaining.slice(0, first), ...path, ...remaining.slice(last + 1)];
    return !(remodel ? live.blockedRoom(result, 0, undefined, false, permitted) : live.blockedRoom(path, 0)) ? result : [];
  }

  function continuation(path: readonly GridPoint[], index: number, at?: GridPoint | null, permitted?: readonly string[], required = true): GridPoint[] | null | undefined {
    const room = blockedByEdit(path, index, at, permitted);
    if (!room) return undefined;
    const start = at ?? path[index];
    const route = repair && start ? replan([start, ...path.slice(index + 1)], permitted) : [];
    if (!route.length) { if (required) blockedRooms.add(room.id); return null; }
    return route;
  }

  function move(cursor: RouteCursor | null | undefined, at?: GridPoint | null, permitted?: readonly string[]) {
    if (!cursor?.path?.length) return undefined;
    const path = continuation(cursor.path, Math.floor(cursor.pathIndex), at, permitted);
    if (path) { cursor.path = path; cursor.pathIndex = 0; }
    return path ? true : path;
  }

  // Child, parent, and their two-lane plan form a single movement. Do not
  // route one projection independently if the other cannot use the same door.
  const paired = new Set<RouteCursor>();
  for (const family of Object.values(state.pediatricFamilies ?? {})) {
    const movement = family.movement;
    if (!movement || family.phase === "departed" || family.procedureFlow) continue;
    const child = family.child.kind === "encounter" ? state.encounters[family.child.id]?.patientMovement
      : state.serviceOperations.find(row => row.id === family.child.id);
    const parent = state.retailExternalActors.find(row => row.id === family.parentActorId);
    if (!child || !parent || child.pathIndex >= child.path.length - 1) continue;
    paired.add(child); paired.add(parent);
    const barrier = blockedByEdit(movement.childPath, movement.pathIndex) ??
      blockedByEdit(movement.parentPath, movement.pathIndex);
    if (!barrier) {
      if (repair && !remodel) movement.doorIds = movement.doorIds.filter(id => doorIds.has(id));
      continue;
    }
    const goal = movement.childPath.at(-1);
    const reservation = same(family.reservation?.childLocation, goal) ? family.reservation : null;
    const plan = repair && planPediatricPair(state, context, family, reservation, goal, true, remodel);
    if (!plan || !same(goal, plan.movement.childPath.at(-1)) ||
      !same(movement.parentPath.at(-1), plan.movement.parentPath.at(-1)) ||
      !same(movement.childPath[movement.pathIndex], plan.movement.childPath[0]) ||
      !same(parent.location ?? undefined, plan.movement.parentPath[0]) ||
      live.blockedRoom(plan.movement.childPath, 0) || live.blockedRoom(plan.movement.parentPath, 0)) {
      blockedRooms.add(barrier.id);
      continue;
    }
    family.movement = { ...plan.movement, lastMovedAtFacilityTick: movement.lastMovedAtFacilityTick };
    child.path = plan.movement.childPath; child.pathIndex = 0;
    parent.path = plan.movement.parentPath; parent.pathIndex = 0;
  }

  function frozenLeg(path: GridPoint[], startsAt: number, tilesPerTick: number): GridPoint[] | undefined {
    if (path.length < 2) return undefined;
    const cursor = Math.min(path.length - 1, Math.max(0, state.facilityTick - startsAt) * tilesPerTick);
    const route = continuation(path, cursor);
    return route ? [...path.slice(0, cursor), ...route] : undefined;
  }

  for (const encounter of Object.values(state.encounters)) {
    if (encounter.patientMovement && !paired.has(encounter.patientMovement)) {
      const repaired = move(encounter.patientMovement, encounter.patientLocation);
      const pending = encounter.pendingResult;
      if (remodel && !state.paused && repaired === null && encounter.patientMovement.kind === "departing_for_offsite_testing" &&
          pending?.deliveredAtTick === null && !pending.diagnosticTiming && pending.offsiteTravel && pending.offsiteReturnStartedAtTick === null) {
        // Direct edits to a running legacy clinic cannot leave a broken
        // cached departure live. Its existing retry keeps the accepted result.
        encounter.patientMovement = null;
        pending.offsiteTravel = null;
      }
    }
    const pending = encounter.pendingResult;
    if (pending?.deliveredAtTick === null) {
      const onsite = pending.patientTravel;
      const offsite = pending.offsiteTravel;
      const travel = onsite ?? offsite;
      if (travel) {
        const speed = travel.tilesPerTick;
        const outbound = state.facilityTick < travel.outboundArrivalTick && frozenLeg(travel.outboundPath, travel.outboundStartTick, speed);
        if (outbound) {
          const oldArrival = travel.outboundArrivalTick;
          const delay = Math.max(0, travel.outboundStartTick + Math.ceil((outbound.length - 1) / speed) - oldArrival);
          travel.outboundPath = outbound;
          travel.outboundArrivalTick += delay;
          if (onsite) onsite.serviceCompletionTick += delay;
          if (offsite) offsite.returnStartTick += delay;
          travel.returnArrivalTick += delay;
          deferPendingForTravelDelay(pending, delay, oldArrival);
        }
        const returnStart = onsite?.serviceCompletionTick ?? offsite!.returnStartTick;
        const returning = state.facilityTick < travel.returnArrivalTick && frozenLeg(travel.returnPath, returnStart, speed);
        if (returning) {
          travel.returnPath = returning;
          const arrival = returnStart + Math.ceil((returning.length - 1) / speed);
          const delay = Math.max(0, arrival - travel.returnArrivalTick);
          travel.returnArrivalTick += delay;
          pending.dueTick += delay;
          pending.durationTicks += delay;
        }
        const step = encounter.steps[pending.originatingNodeIndex];
        if ((outbound || returning) && step?.result?.operationId === pending.operationId) step.result = structuredClone(pending);
      }
    }
    const interrupted = encounter.testOnlyContinuation?.saleInterruptedOffsite;
    if (interrupted) {
      const path = continuation(interrupted.returnPath, 0);
      if (path) interrupted.returnPath = path;
    }
  }

  for (const plan of remodel ? getLiveRemodelDiagnosticPlans(state) : getDiagnosticOrderPlans(state)) for (const phase of plan.phases) {
    // Active movement already has a live cursor. Its forecast may contain
    // crossings the actor finished before the remodel began.
    if (phase.status !== "queued" && phase.status !== "pending") continue;
    const required = !remodel || phase.kind === "patient_departure" || phase.kind === "patient_return";
    const route = continuation(phase.forecast.patientPath ?? [], 0, undefined, undefined, required);
    if (route) phase.forecast.patientPath = route;
    const founder = continuation(phase.forecast.founderPath ?? [], 0, undefined, undefined, !remodel);
    if (founder) phase.forecast.founderPath = founder;
    for (const employee of phase.forecast.employeePaths ?? []) {
      const path = continuation(employee.path, 0, undefined, undefined, !remodel);
      if (path) employee.path = path;
    }
  }

  for (const employee of [...state.employees, ...(state.departingEmployees ?? [])]) {
    move(employee, employee.location);
    const task = employee.facilityTask;
    if (!task?.supportDoorId || doorIds.has(task.supportDoorId)) continue;
    const roomId = task.kind === "daily_management_round" ? employee.homeRoomInstanceId : task.targetId;
    const room = state.rooms.find(row => row.id === roomId);
    if (!room) continue;
    const seat = task.kind === "daily_management_round" ? "executiveChair" : task.seatId;
    if (!seat) continue;
    const publicStart = publicEntrance(state, context)?.inside;
    const doorId = live.doorUsedBy(room.id, employee.path.slice(employee.pathIndex)) ??
      (publicStart && findLevelFiveSupportPath(state, room, seat, publicStart, context)?.doorId);
    if (!doorId) blockedRooms.add(room.id);
    else if (repair) task.supportDoorId = doorId;
  }
  for (const operation of state.serviceOperations) {
    if (operation.status === "completed" || operation.status === "cancelled" || paired.has(operation)) continue;
    if (move(operation, operation.location, remodel ? operation.reservedRoomInstanceIds : undefined) && remodel &&
      (operation.resourceWaitReason === "Waiting for a reachable door." || operation.resourceWaitReason === "Waiting for a connected route to the care room.")) {
      operation.resourceWaitReason = null;
    }
  }
  for (const actor of state.retailExternalActors) if (actor.lifecycle !== "departed" && !paired.has(actor)) {
    if (move(actor, actor.location) && remodel && actor.movementWaitReason === "Waiting for a reachable door.") {
      actor.movementWaitReason = null;
    }
  }
  for (const operation of state.retailOperations) {
    if (["completed", "cancelled", "abandoned"].includes(operation.status)) continue;
    const repaired = move(operation, operation.location);
    const checkout = operation.giftCheckout;
    if (!repair || !checkout || (!remodel || !repaired) && doorIds.has(checkout.doorId)) continue;
    const shop = state.rooms.find(room => room.id === operation.outletRoomInstanceId);
    if (!shop) continue;
    const used = live.doorUsedBy(shop.id, operation.path.slice(operation.pathIndex));
    if (used) {
      checkout.doorId = used;
      continue;
    }
    const front = publicEntrance(state, context)?.inside;
    const definition = getRoomDefinition(shop.roomDefinitionId, context);
    if (!checkout.contactId || !front || !definition) continue;
    // A shopper already inside may have no unwalked door edge. Keep its
    // reserved contact and bind it to an opening connected to public floor.
    const route = giftContactPath(state, shop, checkout.contactId, operation.location,
      target => findRouteFromDisplacedLocationToPoint(state, context, operation.location, target),
      door => {
        const cells = getDoorCells(door, shop, definition);
        return !!cells && live.connectedDoorIds.has(door.id) &&
          findCareAwareFacilityPath(state, context, front, cells.outside).length > 0;
      });
    if (route) {
      checkout.doorId = route.doorId;
      if (operation.status === "walking_to_outlet") {
        operation.path = route.path;
        operation.pathIndex = 0;
      }
    }
  }
  for (const trip of state.patientAmenityTrips ?? []) {
    const repaired = move(trip);
    if (trip.amenityKind !== "garden" || (!remodel || !repaired) && doorIds.has(trip.supportDoorId)) continue;
    const room = state.rooms.find(row => row.id === trip.gardenRoomInstanceId);
    if (!room) continue;
    const cursor = Math.floor(trip.pathIndex), current = trip.path[cursor];
    if (trip.status === "returning" && current && getLevelFiveSupportRoomAt(state, current)?.id !== room.id) continue;
    const remaining = trip.path.slice(cursor);
    const goalRoom = live.roomAt(trip.returnTarget)?.room.id;
    const returnOrigin = trip.status === "returning" ? current : trip.path.at(-1);
    const doorId = live.doorUsedBy(room.id, remaining) ?? (returnOrigin && getLevelFiveSupportExitDoorId(state, room,
      findLevelFiveSupportExitPath(state, room, returnOrigin, trip.returnTarget, context, new Set(goalRoom ? [goalRoom] : []))));
    if (!doorId) blockedRooms.add(room.id);
    else if (repair) trip.supportDoorId = doorId;
  }
  const activity = state.environment.founderActivity;
  const repairedFounder = move(activity, state.environment.founderLocation);
  if (remodel && !state.paused && repairedFounder === null && activity?.kind === "walk_to_point" && !activity.workMinutesRemaining) {
    state.environment.founderActivity = { ...activity, kind: "return_to_front_desk", targetId: ROOM_REMODEL_FOUNDER_RETURN,
      path: [], pathIndex: 0, workMinutesRemaining: 0 };
  }
  if (remodel) move(state.environment.suspendedFounderActivity);
  // Suspended activities are replanned by the existing consult resume path.
  // Inspectors use their own clearance graph and revalidate on the command.
  return [...blockedRooms];
}

/** Keep the room-access diagnostics used by Build. A room-level connection
 * can still leave a specific accepted furniture contact or paired route cut. */
export const TRANSLATION_PLAN_EVENT_PREFIX = "event.room-translated.";
export const ROTATION_PLAN_EVENT_PREFIX = "event.room-remodeled.";

const lastRemodel = new WeakMap<DomainEvent, { oldest: DomainEvent; tick: number }>();

/** Derive the edit history from existing events. The tick clone shares their
 * rows, so the legacy watchdog can reuse the lookup across clock pulses. */
export function latestRoomRemodelTick(state: GameState): number {
  const newest = state.events.at(-1), oldest = state.events[0];
  if (!newest || !oldest) return -Infinity;
  const retained = lastRemodel.get(newest);
  if (retained?.oldest === oldest) return retained.tick;
  let tick = -Infinity;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    const cached = lastRemodel.get(event);
    if (cached?.oldest === oldest) { tick = cached.tick; break; }
    if (event.type === "room_rotated" || event.type === "room_moved" &&
      (event.id.startsWith("event.room-moved.") || event.id.startsWith(TRANSLATION_PLAN_EVENT_PREFIX) ||
        event.id.startsWith(ROTATION_PLAN_EVENT_PREFIX))) {
      tick = event.facilityTick;
      break;
    }
  }
  lastRemodel.set(newest, { oldest, tick });
  return tick;
}

export function roomRemodeledWhilePaused(state: GameState): boolean {
  return state.paused && latestRoomRemodelTick(state) === state.facilityTick;
}

export function doorEditedWhilePaused(state: GameState): boolean {
  return state.paused && (state.events.some(event => event.type === "door_removed" && event.facilityTick === state.facilityTick) ||
    roomRemodeledWhilePaused(state));
}

export function getBuildExitAccessValidation(state: GameState, context: DomainContext = PROTOTYPE_DOMAIN_CONTEXT, repairRemodel = false) {
  return withFacilityNavigationScope(() => validateBuildExitAccess(state, context, repairRemodel));
}

function validateBuildExitAccess(state: GameState, context: DomainContext, repairRemodel: boolean) {
  const access = getFacilityAccessValidation(state, context);
  if (!access.valid) return access;
  const cells = publicEntrance(state, context);
  const reached = cells && reachableFacilityRooms(cells.inside, state.rooms, state.doors, facilityDefinitionReader(context));
  const floorIssues = reached ? state.rooms.filter(room => !reached.has(room.id)).map(room => room.id) : [];
  const remodel = roomRemodeledWhilePaused(state);
  // Done previews the same transaction as Play without publishing route writes.
  const routeState = remodel && !repairRemodel ? cloneCommandState(state) : state;
  const routeIssues = floorIssues.length && remodel ? [] : reconcileDoorRoutes(routeState, context, remodel, undefined, remodel);
  const roomIds = [...new Set([...floorIssues, ...routeIssues])];
  if (!roomIds.length) return access;
  const issues = roomIds.map(id => {
    const room = state.rooms.find(row => row.id === id)!;
    const name = getRoomDefinition(room.roomDefinitionId, context)?.displayName ?? room.id;
    return floorIssues.includes(id)
      ? `${name} needs a reachable door. Connect its walkable floor to the Front Desk.`
      : `${name} needs a reachable door for an existing journey. Restore the opening or add another door that reaches the reserved destination.`;
  });
  return { valid: false, issues, reason: issues[0]!, unreachableRoomIds: roomIds };
}
