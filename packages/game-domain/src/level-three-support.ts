import { getRoomUpgradePurchaseCount, getServiceIncomeLine, LEGACY_STAFF_BREAK_MORALE_GAIN } from "@gamify-surgery/balance-config";
import { getExecutiveDeskLocation } from "./executive-management";
import { isEmployeeAwayForTraining } from "./employee-training";
import { getPeriopNurseAttentionQueue } from "./periop-nurse-attention";
import { getClinicalResourceReservations, type ClinicalResourceReservations } from "./service-operations";
import { getRadiologistReadingStation } from "./reading-stations";
import { getEmployeeRoleTrainingPercent, getEmployeeTrainingWorkMinutes } from "./employee-training-effects";
import { findCareAwareFacilityPath } from "./care-room-access";
import { findRouteFromDisplacedLocationToPoint } from "./displaced-routing";
import { findLevelFiveSupportExitPath, findLevelFiveSupportPath, getEmployeeEffectiveMorale, getLevelFiveSupportRoomAt, getLevelFiveSupportTarget } from "./level-five-support";
import { employeeCanStartOptionalWork, wakeEmployeeExit } from "./employee-exit";
import { operatingDayMinutes } from "./alert-cadence";
import { drawStaffBreakOpportunity, getStaffBreakBasisPoints, observeEmployeeWelfare } from "./staff-welfare";
import { recordGuidanceBreakStamp } from "./guidance-tips";
import { getRoomDefinition, isRoomOperationalForFacilityWork } from "./selectors";
import { getRoomNavigableTiles, getRoomNavigationAnchor, rotateRoomLocalPoint } from "./spatial";
import { bindRoomUpgradeSupportWork, createEmployeeRoomUpgradeSupportWork, createRoomUpgradeBreakBenefit, createRoomUpgradeSupportWork } from "./room-upgrade-support";
import type { DomainContext, EmployeeState, GameState, GridPoint, LevelThreeBreakSeatId, PlacedRoom, RetailOperationState, ServiceOperationState } from "./types";

export const LEVEL_THREE_MAINTAINED_ROOM_IDS = [
  "room.ambulatory_or",
  "room.laboratory",
  "room.pharmacy",
] as const;

export const LEVEL_THREE_BREAK_SEATS: ReadonlyArray<{
  id: LevelThreeBreakSeatId;
  contact: { x: number; y: number };
}> = [
  { id: "massage", contact: { x: 1.05, y: 3.5 } },
  { id: "largeNorth", contact: { x: 2, y: 0.28 } },
  { id: "largeSouth", contact: { x: 2, y: 2.32 } },
  { id: "largeWest", contact: { x: 0.55, y: 1.33 } },
  { id: "largeEast", contact: { x: 3.45, y: 1.33 } },
  { id: "smallNorth", contact: { x: 3.32, y: 2.25 } },
  { id: "smallSouth", contact: { x: 2.7, y: 3.8 } },
];

export interface LevelThreeSupportStatus {
  maintenanceDueRoomIds: string[];
  maintenanceOutOfServiceRoomIds: string[];
  queuedQiReviewCount: number;
  completedQiReviewCount: number;
  firstQiReviewCompleted: boolean;
  occupiedBreakSeats: Array<{ roomId: string; seatId: LevelThreeBreakSeatId; employeeId: string }>;
}

export function getLevelThreeSupportStatus(state: GameState): LevelThreeSupportStatus {
  const reviews = state.levelThreeQiReviews ?? [];
  return {
    maintenanceDueRoomIds: state.rooms.filter((room) => room.maintenance?.status === "due").map((room) => room.id),
    maintenanceOutOfServiceRoomIds: state.rooms.filter((room) => room.maintenance?.status === "out_of_service").map((room) => room.id),
    queuedQiReviewCount: reviews.filter((review) => review.status === "queued").length,
    completedQiReviewCount: (state.historyCompaction?.completedQiReviewCount ?? 0) + reviews.filter((review) => review.status === "completed").length,
    firstQiReviewCompleted: Boolean(state.historyCompaction?.completedQiReviewCount) || reviews.some((review) => review.status === "completed"),
    occupiedBreakSeats: state.employees.flatMap((employee) =>
      employee.facilityTask?.kind === "take_break" && employee.facilityTask.targetId && employee.facilityTask.seatId &&
      employee.facilityTask.roomUpgradeBreakBenefit?.roomDefinitionId !== "room.staff_gym"
        ? [{ roomId: employee.facilityTask.targetId, seatId: employee.facilityTask.seatId as LevelThreeBreakSeatId, employeeId: employee.id }]
        : [],
    ),
  };
}

function maintained(room: PlacedRoom): boolean {
  return (LEVEL_THREE_MAINTAINED_ROOM_IDS as readonly string[]).includes(room.roomDefinitionId);
}

function maintenance(room: PlacedRoom): NonNullable<PlacedRoom["maintenance"]> {
  return room.maintenance ??= {
    status: "operational",
    completedUses: 0,
    dueAtFacilityTick: null,
    outOfServiceAtFacilityTick: null,
    appliedUseKeys: [],
  };
}

export function recordLevelThreeRoomUse(
  state: GameState,
  roomId: string,
  useKey: string,
  context: DomainContext,
): void {
  const room = state.rooms.find((candidate) => candidate.id === roomId);
  if (!room || !maintained(room)) return;
  state.levelThreeMaintenanceAppliedUseKeys ??= [];
  if (state.levelThreeMaintenanceAppliedUseKeys.includes(useKey)) return;
  const record = maintenance(room);
  if (record.appliedUseKeys.includes(useKey)) {
    state.levelThreeMaintenanceAppliedUseKeys.push(useKey);
    return;
  }
  state.levelThreeMaintenanceAppliedUseKeys.push(useKey);
  record.appliedUseKeys.push(useKey);
  record.completedUses += 1;
  const tuning = context.balanceRelease.environment.levelThreeSupport;
  if (record.status === "operational" && record.completedUses >= tuning.maintenanceUseThreshold) {
    record.status = "due";
    record.dueAtFacilityTick = state.facilityTick;
    record.outOfServiceAtFacilityTick = state.facilityTick + tuning.maintenanceGraceMinutes;
  }
}

function samePoint(left: GridPoint, right: GridPoint): boolean {
  return left.x === right.x && left.y === right.y;
}

const FOUNDER_BREAK_SEAT_PREFIX = "break-seat:";

/** Founder `sit_in_chair` target for a Break Room seat; the seat id rides in the saved targetId. */
export function formatFounderBreakSeatTargetId(roomId: string, seatId: LevelThreeBreakSeatId): string {
  return `${FOUNDER_BREAK_SEAT_PREFIX}${roomId}:${seatId}`;
}

/** The Break Room seat the founder is walking to or sitting in, if any. */
export function getFounderBreakSeatClaim(state: GameState): { roomId: string; seatId: LevelThreeBreakSeatId } | null {
  const activity = state.environment.founderActivity;
  if (activity?.kind !== "sit_in_chair" || !activity.targetId.startsWith(FOUNDER_BREAK_SEAT_PREFIX)) return null;
  const body = activity.targetId.slice(FOUNDER_BREAK_SEAT_PREFIX.length);
  const split = body.lastIndexOf(":");
  const seatId = body.slice(split + 1);
  const seat = LEVEL_THREE_BREAK_SEATS.find((candidate) => candidate.id === seatId);
  return split > 0 && seat ? { roomId: body.slice(0, split), seatId: seat.id } : null;
}

export function getLevelThreeBreakSeatTarget(state: GameState, room: PlacedRoom, seatId: LevelThreeBreakSeatId, context: DomainContext): GridPoint | null {
  return targetForBreakSeat(state, room, seatId, context);
}

function targetForBreakSeat(state: GameState, room: PlacedRoom, seatId: LevelThreeBreakSeatId, context: DomainContext): GridPoint | null {
  const definition = getRoomDefinition(room.roomDefinitionId, context);
  const seat = LEVEL_THREE_BREAK_SEATS.find((candidate) => candidate.id === seatId);
  if (!definition || !seat) return null;
  const local = rotateRoomLocalPoint(seat.contact, definition, room.orientation);
  return closestBreakContact(getRoomNavigableTiles(room, definition, state.doors), { x: room.x + local.x, y: room.y + local.y });
}

function breakDistance(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.y - right.y);
}

function closestBreakContact(candidates: readonly GridPoint[], exact: GridPoint): GridPoint | null {
  return candidates.slice().sort((left, right) =>
    breakDistance(left, exact) - breakDistance(right, exact) ||
    left.y - right.y || left.x - right.x,
  )[0] ?? null;
}

function serviceNeedsEmployee(operation: ServiceOperationState, employee: EmployeeState): boolean {
  if (operation.status === "completed" || operation.status === "cancelled") return false;
  if (operation.reservedEmployeeIds.includes(employee.id) ||
    operation.providerReservation?.kind === "employee" && operation.providerReservation.employeeId === employee.id) return true;
  if (operation.status === "arriving" && employee.staffRoleDefinitionId === "staff.app" && employee.homeRoomInstanceId &&
      operation.clinicVisit?.requestedRoomInstanceId === employee.homeRoomInstanceId) return true;
  if (operation.status !== "waiting_for_resources" && operation.status !== "waiting_for_next_phase") return false;
  const index = operation.phaseIndex + Number(operation.status === "waiting_for_next_phase");
  const phase = operation.frozenOperationPhases?.[index] ?? getServiceIncomeLine(operation.incomeLineId)?.operation?.phases[index];
  return Boolean(phase?.staffRoleDefinitionIds.includes(employee.staffRoleDefinitionId) ||
    phase?.providerRoleDefinitionIds?.includes(employee.staffRoleDefinitionId));
}

function checkInNeedsStaff(encounter: GameState["encounters"][string] | undefined): boolean {
  return Boolean(encounter && !encounter.resolutionReason &&
    (encounter.checkInStatus !== "checked_in" || encounter.patientMovement?.kind === "returning_from_offsite_testing"));
}

function discussionNeedsStaff(discussion: NonNullable<GameState["employeeDiscussions"]>[string] | undefined): boolean {
  return Boolean(discussion && discussion.lifecycle !== "resolved" && discussion.lifecycle !== "cancelled");
}

function retailNeedsEmployee(operation: RetailOperationState, employee: EmployeeState): boolean {
  return operation.status === "queued" && operation.staffRoleDefinitionId === employee.staffRoleDefinitionId;
}

function clinicalNeedsEmployee(clinical: ClinicalResourceReservations, employee: EmployeeState): boolean {
  return clinical.employeeIds.has(employee.id) || (clinical.staffRoleCounts.get(employee.staffRoleDefinitionId) ?? 0) > 0;
}

function employeeHasCareDemand(state: GameState, employee: EmployeeState, clinical: ClinicalResourceReservations): boolean {
  return clinicalNeedsEmployee(clinical, employee) ||
    employee.staffRoleDefinitionId === "staff.periop_nurse" && getPeriopNurseAttentionQueue(state).length > 0 ||
    state.serviceOperations.some(operation => serviceNeedsEmployee(operation, employee)) ||
    Object.values(state.employeeDiscussions ?? {}).some(discussion => discussion.employeeId === employee.id && discussionNeedsStaff(discussion)) ||
    employee.staffRoleDefinitionId === "staff.receptionist" && Object.values(state.encounters).some(checkInNeedsStaff) ||
    state.retailOperations.some(operation => retailNeedsEmployee(operation, employee));
}

function idle(state: GameState, employee: EmployeeState): boolean {
  if (state.facilityLevel >= 5 && state.outsideRadiologyReads?.some(read => read.employeeId === employee.id)) return false;
  return !isEmployeeAwayForTraining(employee) && !employee.facilityTask && employee.pathIndex >= Math.max(0, employee.path.length - 1) &&
    !state.serviceOperations.some((operation) => operation.status !== "completed" && operation.status !== "cancelled" &&
      (operation.reservedEmployeeIds.includes(employee.id) || operation.providerReservation?.kind === "employee" && operation.providerReservation.employeeId === employee.id)) &&
    !state.retailOperations.some((operation) => operation.servingEmployeeId === employee.id &&
      !["completed", "cancelled", "abandoned"].includes(operation.status)) &&
    !state.retailOperations.some((operation) => operation.actorKind === "employee" && operation.actorId === employee.id &&
      !["completed", "cancelled", "abandoned"].includes(operation.status));
}

function employeeHasAssignedCare(state: GameState, employee: EmployeeState): boolean {
  return state.serviceOperations.some((operation) =>
    operation.status !== "completed" && operation.status !== "cancelled" &&
    (operation.reservedEmployeeIds.includes(employee.id) ||
      operation.providerReservation?.kind === "employee" && operation.providerReservation.employeeId === employee.id),
  ) || state.retailOperations.some((operation) =>
    !["completed", "cancelled", "abandoned"].includes(operation.status) &&
    (operation.servingEmployeeId === employee.id || operation.actorKind === "employee" && operation.actorId === employee.id),
  );
}

function routeEmployeeHome(state: GameState, employee: EmployeeState, context: DomainContext): void {
  if (employeeHasAssignedCare(state, employee)) return;
  const home = employee.homeRoomInstanceId
    ? state.rooms.find((room) => room.id === employee.homeRoomInstanceId)
    : null;
  const definition = home ? getRoomDefinition(home.roomDefinitionId, context) : null;
  if (!home || !definition) {
    employee.path = [{ ...employee.location }];
    employee.pathIndex = 0;
    return;
  }
  if (getExecutiveDeskLocation(state, employee)) {
    const route = findLevelFiveSupportPath(state, home, "executiveChair", employee.location, context);
    employee.path = route?.path ?? [{ ...employee.location }]; employee.pathIndex = 0;
    employee.lastMovedAtFacilityTick = state.facilityTick;
    return;
  }
  const target = getRadiologistReadingStation(state, employee, context)?.location ?? getRoomNavigationAnchor(home, definition, "staff");
  const allowedRooms = new Set([home.id]);
  const supportRoom = getLevelFiveSupportRoomAt(state, employee.location);
  const supportExit = supportRoom ? findLevelFiveSupportExitPath(state, supportRoom, employee.location, target, context, allowedRooms) : [];
  const ordinary = supportExit.length ? supportExit : findCareAwareFacilityPath(state, context, employee.location, target, allowedRooms);
  const path = ordinary.length > 0
    ? ordinary
    : findRouteFromDisplacedLocationToPoint(state, context, employee.location, target, allowedRooms);
  employee.path = path.length > 0 ? path : [{ ...employee.location }];
  employee.pathIndex = 0;
  employee.lastMovedAtFacilityTick = state.facilityTick;
}

function stampBreakAttempt(state: GameState, employee: EmployeeState): void {
  employee.lastBreakAtFacilityTick = state.facilityTick;
  recordGuidanceBreakStamp(state, employee.id);
}

function clearSupportTask(state: GameState, employee: EmployeeState, context: DomainContext): void {
  if (employee.facilityTask?.kind === "take_break") stampBreakAttempt(state, employee);
  if (employee.facilityTask?.kind === "review_ambulatory_qi" && employee.facilityTask.targetId) {
    const review = state.levelThreeQiReviews.find((candidate) => candidate.id === employee.facilityTask!.targetId);
    if (review?.status === "in_progress") {
      review.trainingWork ??= { version: "employee-training-work.v1", durationMinutes: review.roomUpgradeWork?.durationMinutes ?? context.balanceRelease.environment.levelThreeSupport.qiReviewDurationMinutes, remainingMinutes: employee.facilityTask.workMinutesRemaining };
      review.trainingWork.remainingMinutes = employee.facilityTask.workMinutesRemaining;
      review.status = "queued";
      review.surgeonEmployeeId = null;
      review.startedAtFacilityTick = null;
    }
  }
  employee.facilityTask = null;
  wakeEmployeeExit(state, employee.id);
  routeEmployeeHome(state, employee, context);
}

export function releaseDepartingEmployeeSupportTask(state: GameState, employee: EmployeeState, context: DomainContext): void {
  const kind = employee.facilityTask?.kind;
  if (kind === "take_break" || kind === "repair_room" || kind === "review_ambulatory_qi") clearSupportTask(state, employee, context);
}

function reconcileQiAssignments(state: GameState, context: DomainContext): void {
  for (const review of state.levelThreeQiReviews) {
    if (review.status !== "in_progress") continue;
    const surgeon = review.surgeonEmployeeId
      ? state.employees.find((candidate) => candidate.id === review.surgeonEmployeeId && candidate.staffRoleDefinitionId === "staff.surgeon")
      : null;
    const office = surgeon?.homeRoomInstanceId
      ? state.rooms.find((candidate) => candidate.id === surgeon.homeRoomInstanceId && candidate.roomDefinitionId === "room.surgeon_office")
      : null;
    const matchingTask = surgeon?.facilityTask?.kind === "review_ambulatory_qi" && surgeon.facilityTask.targetId === review.id;
    const definition = office ? getRoomDefinition(office.roomDefinitionId, context) : null;
    const target = office && definition ? getRoomNavigationAnchor(office, definition, "staff") : null;
    const routedTarget = surgeon?.path.at(-1);
    if (surgeon && office && matchingTask && target && routedTarget && samePoint(target, routedTarget) && isRoomOperationalForFacilityWork(state, office.id, context)) continue;
    if (surgeon?.facilityTask?.kind === "review_ambulatory_qi" && surgeon.facilityTask.targetId === review.id) {
      if (review.trainingWork) review.trainingWork.remainingMinutes = surgeon.facilityTask.workMinutesRemaining;
      surgeon.facilityTask = null;
      routeEmployeeHome(state, surgeon, context);
    }
    review.status = "queued";
    review.surgeonEmployeeId = null;
    review.startedAtFacilityTick = null;
  }
}

function progressTasks(state: GameState, context: DomainContext, clinical: ClinicalResourceReservations, runtime: BreakRuntime): BreakProgress {
  const founder = getFounderBreakSeatClaim(state);
  const founderClaim = founder ? `${founder.roomId}:${founder.seatId}` : null;
  let seats: Set<string> | undefined;
  let ready: BreakRequest[] | undefined;
  for (const employee of state.employees) {
    // Observe transitions in the existing support pass. Quiet candidates do
    // not enter this pass until their offer is due and actually blocked.
    if (runtime.workerWaits.size) {
      const blocked = runtime.workerWaits.get(employee.id);
      if (blocked && !blocked.stillBlocked(state, employee, clinical)) (ready ??= []).push(blocked.request);
    }
    const task = employee.facilityTask;
    if (!task || !["take_break", "repair_room", "review_ambulatory_qi"].includes(task.kind)) continue;
    let claim: string | undefined;
    if (task.kind === "take_break") {
      claim = activeBreakClaim(state, employee, task, context);
      if (!claim || claim === founderClaim || seats?.has(claim)) {
        clearSupportTask(state, employee, context);
        continue;
      }
    }
    if (employeeHasCareDemand(state, employee, clinical) && task.kind !== "repair_room") {
      // No partial credit. Throttle interrupted attempts too, so short idle
      // gaps cannot repeatedly send the same worker away from incoming care.
      clearSupportTask(state, employee, context);
      continue;
    }
    if (claim) (seats ??= new Set()).add(claim);
    if (employee.pathIndex < Math.max(0, employee.path.length - 1)) continue;
    const endpoint = employee.path.at(-1);
    if (!endpoint || !samePoint(employee.location, endpoint)) continue;
    task.workMinutesRemaining = Math.max(0, task.workMinutesRemaining - 1);
    if (task.kind === "review_ambulatory_qi") {
      const review = state.levelThreeQiReviews.find((candidate) => candidate.id === task.targetId);
      if (review?.trainingWork) review.trainingWork.remainingMinutes = Math.max(0, task.workMinutesRemaining);
    }
    if (task.workMinutesRemaining > 0) continue;
    if (task.kind === "take_break") {
      seats!.delete(claim!);
      const previous = getEmployeeEffectiveMorale(state, employee);
      employee.morale = Math.min(100, employee.morale + (task.roomUpgradeBreakBenefit?.moraleGain ?? LEGACY_STAFF_BREAK_MORALE_GAIN));
      stampBreakAttempt(state, employee);
      observeEmployeeWelfare(state, employee, context, previous);
    } else if (task.kind === "repair_room" && task.targetId) {
      const room = state.rooms.find((candidate) => candidate.id === task.targetId);
      if (room?.maintenance) {
        room.maintenance = { status: "operational", completedUses: 0, dueAtFacilityTick: null, outOfServiceAtFacilityTick: null, appliedUseKeys: room.maintenance.appliedUseKeys };
      }
    } else if (task.kind === "review_ambulatory_qi" && task.targetId) {
      const review = state.levelThreeQiReviews.find((candidate) => candidate.id === task.targetId);
      if (review) {
        review.status = "completed";
        review.completedAtFacilityTick = state.facilityTick;
      }
    }
    employee.facilityTask = null;
    wakeEmployeeExit(state, employee.id);
    routeEmployeeHome(state, employee, context);
  }
  if (founderClaim) (seats ??= new Set()).add(founderClaim);
  return { seats, ready };
}

function reconcileMaintenance(state: GameState): void {
  const activeRoomIds = new Set(state.serviceOperations.filter((operation) => operation.status !== "completed" && operation.status !== "cancelled").flatMap((operation) => [
    ...operation.reservedRoomInstanceIds,
    ...(operation.transitionHeldRoomInstanceIds ?? []),
    ...(operation.periopBedReservation ? [operation.periopBedReservation.roomInstanceId] : []),
  ]));
  const activeRetailRoomIds = new Set(state.retailOperations.filter((operation) =>
    operation.status === "purchasing",
  ).map((operation) => operation.outletRoomInstanceId));
  for (const room of state.rooms) {
    if (!maintained(room)) continue;
    const record = maintenance(room);
    if (record.status === "due" && record.outOfServiceAtFacilityTick !== null &&
        state.facilityTick >= record.outOfServiceAtFacilityTick &&
        !activeRoomIds.has(room.id) && !activeRetailRoomIds.has(room.id)) {
      record.status = "out_of_service";
    }
  }
}

function enqueueQi(state: GameState, context: DomainContext): void {
  const reviewedReceiptIds = new Set(state.levelThreeQiReviews.map((review) => review.receiptId));
  for (const receipt of state.serviceIncomeReceipts) {
    if (receipt.incomeLineId !== "income.ambulatory_operation" && receipt.incomeLineId !== "income.ambulatory_operation_extended") continue;
    if (reviewedReceiptIds.has(receipt.id)) continue;
    const baselineMinutes = context.balanceRelease.environment.levelThreeSupport.qiReviewDurationMinutes;
    const employeeReductionPercent = getEmployeeRoleTrainingPercent(state, "staff.surgeon");
    const durationMinutes = getEmployeeTrainingWorkMinutes(baselineMinutes, employeeReductionPercent);
    state.levelThreeQiReviews.push({
      id: `level-three-qi.${state.levelThreeQiReviewSequence++}`,
      receiptId: receipt.id,
      status: "queued",
      surgeonEmployeeId: null,
      enqueuedAtFacilityTick: state.facilityTick,
      startedAtFacilityTick: null,
      completedAtFacilityTick: null,
      trainingWork: { version: "employee-training-work.v1", durationMinutes, remainingMinutes: durationMinutes },
      roomUpgradeWork: createRoomUpgradeSupportWork(state, "quality_review_duration_reduction_percent", baselineMinutes, employeeReductionPercent),
    });
    reviewedReceiptIds.add(receipt.id);
  }
}

function routeTask(state: GameState, employee: EmployeeState, target: GridPoint, allowedRoomId: string, context: DomainContext): boolean {
  const allowedRooms = new Set([allowedRoomId]);
  const ordinary = findCareAwareFacilityPath(state, context, employee.location, target, allowedRooms);
  const path = ordinary.length > 0 ? ordinary : findRouteFromDisplacedLocationToPoint(state, context, employee.location, target, allowedRooms);
  if (path.length === 0 || !samePoint(path.at(-1)!, target)) return false;
  employee.path = path;
  employee.pathIndex = 0;
  employee.lastMovedAtFacilityTick = state.facilityTick;
  return true;
}

function assignRepairs(state: GameState, context: DomainContext): void {
  const tuning = context.balanceRelease.environment.levelThreeSupport;
  const activeRoomIds = new Set(state.serviceOperations.filter((operation) => operation.status !== "completed" && operation.status !== "cancelled").flatMap((operation) => [
    ...operation.reservedRoomInstanceIds,
    ...(operation.transitionHeldRoomInstanceIds ?? []),
  ]));
  const purchasingRoomIds = new Set(state.retailOperations.filter((operation) => operation.status === "purchasing").map((operation) => operation.outletRoomInstanceId));
  for (const room of state.rooms.filter((candidate) => candidate.maintenance?.status === "due" || candidate.maintenance?.status === "out_of_service")) {
    if (activeRoomIds.has(room.id) || purchasingRoomIds.has(room.id)) continue;
    if (state.employees.some((employee) => employee.facilityTask?.kind === "repair_room" && employee.facilityTask.targetId === room.id)) continue;
    const repairer = state.employees.find((employee) => {
      if (employee.staffRoleDefinitionId !== "staff.repair_person" || !idle(state, employee) || !employeeCanStartOptionalWork(employee)) return false;
      const home = employee.homeRoomInstanceId ? state.rooms.find((candidate) => candidate.id === employee.homeRoomInstanceId) : null;
      return home?.roomDefinitionId === "room.maintenance_workshop" && isRoomOperationalForFacilityWork(state, home.id, context);
    });
    const definition = getRoomDefinition(room.roomDefinitionId, context);
    if (!repairer || !definition || !routeTask(state, repairer, getRoomNavigationAnchor(room, definition, "staff"), room.id, context)) continue;
    room.maintenance!.status = "out_of_service";
    const employeeReductionPercent = getEmployeeRoleTrainingPercent(state, "staff.repair_person");
    const roomUpgradeWork = createEmployeeRoomUpgradeSupportWork(state, repairer, "repair_duration_reduction_percent", tuning.repairDurationMinutes, employeeReductionPercent, context);
    repairer.facilityTask = { kind: "repair_room", targetId: room.id, startedAtFacilityTick: state.facilityTick,
      workMinutesRemaining: roomUpgradeWork?.durationMinutes ?? getEmployeeTrainingWorkMinutes(tuning.repairDurationMinutes, employeeReductionPercent),
      ...(roomUpgradeWork ? { roomUpgradeWork } : {}) };
  }
}

function assignQi(state: GameState, context: DomainContext, clinical: ClinicalResourceReservations): void {
  if (state.levelThreeQiReviews.some((candidate) => candidate.status === "in_progress")) return;
  const review = state.levelThreeQiReviews.find((candidate) => candidate.status === "queued");
  if (!review) return;
  const surgeon = state.employees.find((employee) => employee.staffRoleDefinitionId === "staff.surgeon" && idle(state, employee) &&
    employeeCanStartOptionalWork(employee) && !employeeHasCareDemand(state, employee, clinical));
  const office = surgeon?.homeRoomInstanceId ? state.rooms.find((candidate) => candidate.id === surgeon.homeRoomInstanceId) : null;
  const definition = office ? getRoomDefinition(office.roomDefinitionId, context) : null;
  if (!surgeon || office?.roomDefinitionId !== "room.surgeon_office" || !definition || !isRoomOperationalForFacilityWork(state, office.id, context)) return;
  if (!routeTask(state, surgeon, getRoomNavigationAnchor(office, definition, "staff"), office.id, context)) return;
  if (review.roomUpgradeWork?.durationMinutes === null) {
    const durationMinutes = bindRoomUpgradeSupportWork(review.roomUpgradeWork, office.id);
    review.trainingWork = { version: "employee-training-work.v1", durationMinutes, remainingMinutes: durationMinutes };
  }
  review.status = "in_progress";
  review.surgeonEmployeeId = surgeon.id;
  review.startedAtFacilityTick = state.facilityTick;
  surgeon.facilityTask = { kind: "review_ambulatory_qi", targetId: review.id, startedAtFacilityTick: state.facilityTick,
    workMinutesRemaining: review.trainingWork?.remainingMinutes ?? context.balanceRelease.environment.levelThreeSupport.qiReviewDurationMinutes,
    ...(review.roomUpgradeWork ? { roomUpgradeWork: review.roomUpgradeWork } : {}) };
}

type AssignedBreak = NonNullable<EmployeeState["facilityTask"]>;
type BreakContact = { id: LevelThreeBreakSeatId | "benchSeat" | "stretchSpot"; point: GridPoint };
type BreakRoom = { id: string; index: number; key: string; gym: boolean; contacts: readonly BreakContact[] };
type BreakRequest = {
  employeeId: string;
  tick: number;
  chance: number;
};
type BreakBlock = (state: GameState, employee: EmployeeState, clinical: ClinicalResourceReservations) => boolean;
type BreakWait = { request: BreakRequest; stillBlocked: BreakBlock };
type BreakProgress = { seats?: Set<string>; ready?: BreakRequest[] };
type BreakRuntime = {
  seed: string;
  shift: number;
  shiftMinutes: number;
  roster: ReadonlySet<string>;
  enrolled: boolean;
  scheduled: readonly BreakRequest[];
  head: number;
  workerWaits: ReadonlyMap<string, BreakWait>;
  seatWaits: ReadonlyMap<string, BreakRequest>;
  policyWaits: ReadonlyMap<string, BreakRequest>;
  policyReady?: ReadonlySet<string>;
  occupied?: ReadonlySet<string>;
  rooms: readonly BreakRoom[];
  roomsSource: GameState["rooms"];
  doorsSource: GameState["doors"];
  roomCount: number;
  doorCount: number;
  layoutChanged: boolean;
};
const breakRuntimes = new WeakMap<GameState, BreakRuntime>();
const noWorkerWaits: ReadonlyMap<string, BreakWait> = new Map();
const noSeatWaits: ReadonlyMap<string, BreakRequest> = new Map();

function breakLayoutChanged(state: GameState, runtime: BreakRuntime): boolean {
  return runtime.layoutChanged || runtime.roomsSource !== state.rooms || runtime.doorsSource !== state.doors ||
    runtime.roomCount !== state.rooms.length || runtime.doorCount !== state.doors.length;
}

/** Reuse derived requests across reducer snapshots. Collections stay shared
 * until an offer, release, roster or geometry event changes them. */
export function inheritStaffBreakRuntime(before: GameState | undefined, after: GameState): void {
  if (!before) {
    breakRuntimes.delete(after);
    return;
  }
  const runtime = breakRuntimes.get(before);
  if (!runtime || breakRuntimes.has(after)) return;
  breakRuntimes.set(after, {
    ...runtime, layoutChanged: breakLayoutChanged(before, runtime),
    roomsSource: after.rooms, doorsSource: after.doors, roomCount: after.rooms.length, doorCount: after.doors.length,
  });
}

export function invalidateStaffBreakLayout(state: GameState): void {
  const runtime = breakRuntimes.get(state);
  if (runtime && !runtime.layoutChanged) breakRuntimes.set(state, { ...runtime, layoutChanged: true });
}

export function wakeStaffBreakPolicy(state: GameState, employeeId: string): void {
  const runtime = breakRuntimes.get(state);
  if (!runtime?.policyWaits.has(employeeId) || runtime.policyReady?.has(employeeId)) return;
  breakRuntimes.set(state, { ...runtime, policyReady: new Set([...(runtime.policyReady ?? []), employeeId]) });
}

function cacheBreakRooms(state: GameState, previous: readonly BreakRoom[], context: DomainContext): BreakRoom[] {
  const rooms: BreakRoom[] = [];
  let roomCount = 0, gymCount = 0;
  for (const [index, room] of state.rooms.entries()) {
    const gym = room.roomDefinitionId === "room.staff_gym";
    if (gym ? state.facilityLevel < 5 || gymCount >= 1 : room.roomDefinitionId !== "room.staff_break" || roomCount >= 3) continue;
    const definition = getRoomDefinition(room.roomDefinitionId, context);
    if (!definition) continue;
    if (gym) gymCount++;
    else roomCount++;
    const doors = state.doors.filter(door => door.roomId === room.id)
      .map(door => `${door.id}/${door.side}/${door.offset}`).join(";");
    const key = `${room.roomDefinitionId}/${room.x}/${room.y}/${room.orientation}/${doors}`;
    const old = previous.find(entry => entry.id === room.id && entry.key === key);
    if (old) {
      rooms.push(old.index === index ? old : { ...old, index });
      continue;
    }
    const contacts: BreakContact[] = [];
    if (gym) {
      for (const id of ["benchSeat", "stretchSpot"] as const) {
        const point = getLevelFiveSupportTarget(room, id);
        if (point) contacts.push({ id, point });
      }
    } else {
      const navigable = getRoomNavigableTiles(room, definition, state.doors);
      for (const { id, contact } of LEVEL_THREE_BREAK_SEATS) {
        const local = rotateRoomLocalPoint(contact, definition, room.orientation);
        const point = closestBreakContact(navigable, { x: room.x + local.x, y: room.y + local.y });
        if (point) contacts.push({ id, point });
      }
    }
    rooms.push({ id: room.id, index, key, gym, contacts });
  }
  return rooms;
}

function compareBreakRequests(left: BreakRequest, right: BreakRequest): number {
  return left.tick - right.tick || left.employeeId.localeCompare(right.employeeId);
}

function breakRuntime(state: GameState, context: DomainContext): BreakRuntime {
  const previous = breakRuntimes.get(state);
  const layoutChanged = !previous || breakLayoutChanged(state, previous);
  const shiftMinutes = operatingDayMinutes(context);
  const shift = Math.floor(state.facilityTick / shiftMinutes);
  const rooms = layoutChanged ? cacheBreakRooms(state, previous?.rooms ?? [], context) : previous.rooms;
  const sameShift = previous?.shift === shift && previous.shiftMinutes === shiftMinutes && previous.seed === state.campaignSeed;
  if (sameShift && !layoutChanged && previous.roster.size === state.employees.length) return previous;

  // Preserve draws already made this shift on hire, departure and room edits.
  const keepOffers = sameShift && previous.enrolled;
  const enrolled = keepOffers || rooms.length > 0;
  const roster = new Set<string>();
  const scheduled = keepOffers ? previous.scheduled.slice(previous.head) : [];
  const cooldown = context.balanceRelease.environment.levelThreeSupport.breakCooldownMinutes;
  const start = shift * shiftMinutes;
  for (const employee of state.employees) {
    roster.add(employee.id);
    if (!enrolled || keepOffers && previous.roster.has(employee.id)) continue;
    const last = employee.lastBreakAtFacilityTick ?? null;
    if (employee.facilityTask?.kind === "take_break" || last !== null && last >= start) continue;
    const offer = drawStaffBreakOpportunity(state.campaignSeed, employee.id, shift, shiftMinutes);
    if (last !== null && offer.tick - last < cooldown) continue;
    scheduled.push({ employeeId: employee.id, ...offer });
  }
  return {
    seed: state.campaignSeed, shift, shiftMinutes, roster, enrolled, scheduled: scheduled.filter(request => roster.has(request.employeeId)).sort(compareBreakRequests),
    head: 0, workerWaits: keepOffers ? new Map([...previous.workerWaits].filter(([id]) => roster.has(id))) : noWorkerWaits,
    seatWaits: keepOffers ? new Map([...previous.seatWaits].filter(([id]) => roster.has(id))) : noSeatWaits,
    policyWaits: keepOffers ? new Map([...previous.policyWaits].filter(([id]) => roster.has(id))) : noSeatWaits,
    policyReady: keepOffers ? previous.policyReady : undefined,
    occupied: previous?.occupied, rooms,
    roomsSource: state.rooms, doorsSource: state.doors, roomCount: state.rooms.length, doorCount: state.doors.length, layoutChanged,
  };
}

function activeBreakClaim(state: GameState, employee: EmployeeState, task: AssignedBreak, context: DomainContext): string | undefined {
  if (!task.targetId || !task.seatId) return undefined;
  const room = state.rooms.find(candidate => candidate.id === task.targetId);
  if (!room || !isRoomOperationalForFacilityWork(state, room.id, context)) return undefined;
  const endpoint = employee.path.at(-1);
  if (!endpoint) return undefined;
  if (room.roomDefinitionId === "room.staff_gym") {
    const contact = getLevelFiveSupportTarget(room, task.seatId);
    if (state.facilityLevel < 5 || task.roomUpgradeBreakBenefit?.roomDefinitionId !== room.roomDefinitionId || !contact || !samePoint(endpoint, contact) ||
      !state.doors.some(door => door.id === task.supportDoorId && door.roomId === room.id)) return undefined;
  } else if (room.roomDefinitionId !== "room.staff_break" || !LEVEL_THREE_BREAK_SEATS.some(seat => seat.id === task.seatId)) return undefined;
  return `${room.id}:${task.seatId}`;
}

function unavailableForBreak(employee: EmployeeState): boolean {
  return !!employee.facilityTask || isEmployeeAwayForTraining(employee) || !employeeCanStartOptionalWork(employee) ||
    employee.pathIndex < Math.max(0, employee.path.length - 1);
}

function retailHasEmployee(operation: RetailOperationState, employee: EmployeeState): boolean {
  return retailNeedsEmployee(operation, employee) ||
    !["completed", "cancelled", "abandoned"].includes(operation.status) &&
    (operation.servingEmployeeId === employee.id || operation.actorKind === "employee" && operation.actorId === employee.id);
}

/** Remember the actual current blocker. The existing work pass observes that
 * fact releasing, then dispatch applies the ordinary care and route checks. */
function currentBreakBlock(state: GameState, employee: EmployeeState, clinical: ClinicalResourceReservations): BreakBlock | undefined {
  if (unavailableForBreak(employee)) return (_state, worker) => unavailableForBreak(worker);
  if (clinicalNeedsEmployee(clinical, employee)) return (_state, worker, reservations) => clinicalNeedsEmployee(reservations, worker);

  const serviceIndex = state.serviceOperations.findIndex(operation => serviceNeedsEmployee(operation, employee));
  if (serviceIndex !== -1) {
    const id = state.serviceOperations[serviceIndex]!.id;
    return (next, worker) => {
      const operation = next.serviceOperations[serviceIndex];
      return operation?.id === id && serviceNeedsEmployee(operation, worker);
    };
  }

  if (employee.staffRoleDefinitionId === "staff.periop_nurse") {
    const attention = getPeriopNurseAttentionQueue(state)[0];
    if (attention) {
      const index = state.serviceOperations.indexOf(attention.operation), id = attention.operation.id;
      const phase = attention.task.phaseIndex;
      return next => {
        const operation = next.serviceOperations[index];
        return operation?.id === id && operation.status === "in_service" && operation.phaseIndex === phase &&
          Boolean(operation.periopNurseAttention?.tasks.some(task => task.phaseIndex === phase &&
            task.employeeId === null && task.completedAtFacilityTick === null));
      };
    }
  }

  const discussion = Object.entries(state.employeeDiscussions ?? {}).find(([, row]) =>
    row.employeeId === employee.id && discussionNeedsStaff(row));
  if (discussion) {
    const [id] = discussion;
    return next => discussionNeedsStaff(next.employeeDiscussions?.[id]);
  }

  if (employee.staffRoleDefinitionId === "staff.receptionist") {
    const encounter = Object.values(state.encounters).find(checkInNeedsStaff);
    if (encounter) {
      const { id } = encounter;
      return next => checkInNeedsStaff(next.encounters[id]);
    }
  }

  const retailIndex = state.retailOperations.findIndex(operation => retailHasEmployee(operation, employee));
  if (retailIndex !== -1) {
    const id = state.retailOperations[retailIndex]!.id;
    return (next, worker) => {
      const operation = next.retailOperations[retailIndex];
      return operation?.id === id && retailHasEmployee(operation, worker);
    };
  }

  const outside = state.facilityLevel >= 5 && state.outsideRadiologyReads?.find(read => read.employeeId === employee.id);
  if (outside) {
    const { sequence } = outside;
    return next => next.outsideRadiologyReads?.some(read => read.sequence === sequence) ?? false;
  }
}

function offerBreak(state: GameState, employee: EmployeeState, runtime: BreakRuntime, seats: Set<string> | undefined, context: DomainContext): string | undefined {
  // Join at most the bounded rooms' real contacts to ordinary routes. Room
  // and contact distance only order candidates, never authorize a path.
  const options = runtime.rooms.flatMap(slot => {
    const room = state.rooms[slot.index];
    return room?.id === slot.id && isRoomOperationalForFacilityWork(state, room.id, context)
      ? slot.contacts.filter(contact => !seats?.has(`${room.id}:${contact.id}`)).map(contact => ({ room, gym: slot.gym, contact }))
      : [];
  }).sort((left, right) => breakDistance(left.contact.point, employee.location) - breakDistance(right.contact.point, employee.location) ||
    left.room.id.localeCompare(right.room.id));
  for (const { room, gym, contact } of options) {
    const tuning = context.balanceRelease.environment.levelThreeSupport;
    let door: string | undefined;
    if (gym) {
      const route = findLevelFiveSupportPath(state, room, contact.id, employee.location, context);
      if (!route) continue;
      employee.path = route.path;
      employee.pathIndex = 0;
      employee.lastMovedAtFacilityTick = state.facilityTick;
      door = route.doorId;
    } else if (!routeTask(state, employee, contact.point, room.id, context)) continue;
    employee.facilityTask = {
      kind: "take_break", targetId: room.id, seatId: contact.id, startedAtFacilityTick: state.facilityTick,
      workMinutesRemaining: tuning.breakDurationMinutes,
      roomUpgradeBreakBenefit: createRoomUpgradeBreakBenefit(room, tuning.breakMoraleGain),
      ...(door ? { supportDoorId: door } : {}),
    };
    return `${room.id}:${contact.id}`;
  }
}

function dispatchBreaks(state: GameState, context: DomainContext, clinical: ClinicalResourceReservations, runtime: BreakRuntime, progress: BreakProgress): void {
  let { head } = runtime;
  let seats = progress.seats;
  const ready = progress.ready ?? [];
  const seatReleased = runtime.occupied && [...runtime.occupied].some(claim => !seats?.has(claim));
  if (runtime.layoutChanged || seatReleased) ready.push(...runtime.seatWaits.values());
  if (runtime.layoutChanged) {
    ready.push(...runtime.policyWaits.values());
    for (const entry of runtime.workerWaits.values()) ready.push(entry.request);
  } else if (runtime.policyReady) {
    for (const id of runtime.policyReady) {
      const request = runtime.policyWaits.get(id);
      if (request) ready.push(request);
    }
  }
  while (head < runtime.scheduled.length && runtime.scheduled[head]!.tick <= state.facilityTick) ready.push(runtime.scheduled[head++]!);
  if (!ready.length) {
    if (runtime.layoutChanged || runtime.occupied !== seats || !breakRuntimes.has(state)) {
      breakRuntimes.set(state, { ...runtime, occupied: seats, layoutChanged: false });
    }
    return;
  }
  const workerWaits = new Map(runtime.workerWaits), seatWaits = new Map(runtime.seatWaits), policyWaits = new Map(runtime.policyWaits);
  const tuning = context.balanceRelease.environment.levelThreeSupport;
  const shiftStart = runtime.shift * runtime.shiftMinutes;
  for (const request of [...new Set(ready)].sort(compareBreakRequests)) {
    const { employeeId } = request;
    workerWaits.delete(employeeId);
    seatWaits.delete(employeeId);
    policyWaits.delete(employeeId);
    const employee = state.employees.find(row => row.id === employeeId);
    if (!employee || employee.facilityTask?.kind === "take_break") continue;
    const previousBreak = employee.lastBreakAtFacilityTick ?? null;
    if (previousBreak !== null && previousBreak >= shiftStart) continue;
    const morale = getEmployeeEffectiveMorale(state, employee);
    const cooldown = tuning.breakCooldownMinutes * (morale >= tuning.breakHighMoraleThreshold ? tuning.breakHighMoraleCooldownMultiplier : 1);
    // An opportunity is tied to the original offset, even if bad access,
    // occupied seats or a native reopen delays the first eligible start.
    if (request.chance >= getStaffBreakBasisPoints(morale, shiftStart - (previousBreak ?? employee.hiredAtFacilityTick), context) ||
        previousBreak !== null && request.tick - previousBreak < cooldown) {
      policyWaits.set(employeeId, request);
      continue;
    }
    const blocker = currentBreakBlock(state, employee, clinical);
    if (blocker) {
      workerWaits.set(employeeId, { request, stillBlocked: blocker });
      continue;
    }
    const claimed = offerBreak(state, employee, runtime, seats, context);
    if (claimed) (seats ??= new Set()).add(claimed);
    else seatWaits.set(employeeId, request);
  }
  breakRuntimes.set(state, { ...runtime, head, workerWaits, seatWaits, policyWaits, policyReady: undefined, occupied: seats, layoutChanged: false });
}

export function interruptBreaksForRoomSale(state: GameState, roomId: string, context: DomainContext): void {
  for (const employee of state.employees) {
    if (employee.facilityTask?.kind === "take_break" && employee.facilityTask.targetId === roomId) clearSupportTask(state, employee, context);
  }
}

/** One clinic-wide daily benefit: the best reachable operational staff room,
 * not the sum of rooms. Busy staff benefit without leaving a care assignment. */
export function getBestOperationalStaffRoomMoraleBonus(state: GameState, context: DomainContext): number {
  if (state.facilityLevel < 3) return 0;
  const tuning = context.balanceRelease.environment.levelThreeSupport;
  return state.rooms.reduce((best, room) => {
    if (!(room.roomDefinitionId === "room.staff_break" || state.facilityLevel >= 5 && room.roomDefinitionId === "room.staff_gym") ||
        !isRoomOperationalForFacilityWork(state, room.id, context)) return best;
    return Math.max(best, tuning.staffRoomMoraleBonusPerDay +
      getRoomUpgradePurchaseCount(room.upgradeLevel) * tuning.staffRoomMoraleBonusPerUpgrade);
  }, 0);
}

export function advanceLevelThreeSupport(state: GameState, context: DomainContext): void {
  state.levelThreeQiReviews ??= [];
  state.levelThreeQiReviewSequence ??= state.levelThreeQiReviews.reduce((highest, review) => {
    const match = /^level-three-qi\.(\d+)$/.exec(review.id);
    return match ? Math.max(highest, Number.parseInt(match[1]!, 10) + 1) : highest;
  }, 0);
  state.levelThreeMaintenanceAppliedUseKeys ??= state.rooms.flatMap((room) => room.maintenance?.appliedUseKeys ?? []);
  reconcileQiAssignments(state, context);
  const clinical = getClinicalResourceReservations(state, context);
  const runtime = breakRuntime(state, context);
  const progress = progressTasks(state, context, clinical, runtime);
  reconcileMaintenance(state);
  enqueueQi(state, context);
  assignRepairs(state, context);
  assignQi(state, context, clinical);
  dispatchBreaks(state, context, clinical, runtime, progress);
}
