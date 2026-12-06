import { getServiceIncomeLine, SERVICE_INCOME_CATALOG } from "@gamify-surgery/balance-config";
import { getDiagnosticOrderPlans } from "./diagnostic-timing";
import { isEmployeeAssignedToOperationalRoom, isRoomOperationalForFacilityWork } from "./selectors";
import type { DiagnosticOrderPlan, DiagnosticResourceChoice, DomainContext, EmployeeState, GameState, PendingResult, ServiceOperationState } from "./types";

type PendingExit = { role: string; work: ReadonlySet<string>; protectedCoverage?: boolean };
type ExitIndex = { pending: ReadonlyMap<string, PendingExit>; ready: ReadonlySet<string> };
const emptyIndex: ExitIndex = { pending: new Map(), ready: new Set() };
const indexes = new WeakMap<GameState, ExitIndex>();

function indexFor(state: GameState): ExitIndex {
  const cached = indexes.get(state);
  if (cached) return cached;
  const pending = new Map<string, PendingExit>();
  for (const employee of state.employees) {
    if (employee.resignationNotice?.[1]) pending.set(employee.id, { role: employee.staffRoleDefinitionId, work: new Set() });
  }
  const index = pending.size ? { pending, ready: new Set(pending.keys()) } : emptyIndex;
  indexes.set(state, index);
  return index;
}

/** Ticks and commands own their resulting snapshots. Only real events copy an index. */
export function inheritEmployeeExitIndex(before: GameState, next: GameState): void {
  if (!indexes.has(next)) indexes.set(next, indexFor(before));
}

export function hasPendingEmployeeExits(state: GameState): boolean {
  return indexFor(state).pending.size > 0;
}

export function employeeHasPendingExit(state: GameState, employeeId: string): boolean {
  return indexes.get(state)?.pending.has(employeeId) ?? false;
}

export function requestEmployeeExit(state: GameState, employee: EmployeeState, phase: 1 | 2, anchor: number): void {
  if (employee.resignationNotice?.[1] === phase) return;
  const index = indexFor(state);
  employee.resignationNotice = [anchor, phase];
  const pending = new Map(index.pending);
  pending.set(employee.id, { role: employee.staffRoleDefinitionId, work: new Set() });
  indexes.set(state, { pending, ready: new Set([...index.ready, employee.id]) });
  wakeEmployeeExitsForCoverage(state, employee.staffRoleDefinitionId);
}

export function clearPendingEmployeeExit(state: GameState, employeeId: string): void {
  const index = indexFor(state);
  if (!index.pending.has(employeeId)) return;
  const pending = new Map(index.pending), ready = new Set(index.ready);
  pending.delete(employeeId);
  ready.delete(employeeId);
  indexes.set(state, pending.size ? { pending, ready } : emptyIndex);
  wakeEmployeeExitsForCoverage(state, index.pending.get(employeeId)!.role);
}

function wakeWhere(state: GameState, predicate: (entry: PendingExit, id: string) => boolean, invalidateCoverage = false): void {
  const index = indexes.get(state);
  if (!index?.pending.size) return;
  let ready: Set<string> | undefined;
  let pending: Map<string, PendingExit> | undefined;
  for (const [id, entry] of index.pending) {
    if (!predicate(entry, id)) continue;
    if (!index.ready.has(id)) (ready ??= new Set(index.ready)).add(id);
    if (invalidateCoverage && entry.protectedCoverage !== undefined) {
      (pending ??= new Map(index.pending)).set(id, { role: entry.role, work: entry.work });
    }
  }
  if (ready || pending) indexes.set(state, { pending: pending ?? index.pending, ready: ready ?? index.ready });
}

export function wakeEmployeeExit(state: GameState, employeeId: string | null | undefined): void {
  if (employeeId && indexes.get(state)?.pending.has(employeeId)) wakeWhere(state, (_entry, id) => id === employeeId);
}

export function wakeEmployeeExitsForWork(state: GameState, workId: string): void {
  if (indexes.get(state)?.pending.size) wakeWhere(state, (entry) => entry.work.has(workId));
}

export function wakeEmployeeExitsForCoverage(state: GameState, role?: string): void {
  if (indexes.get(state)?.pending.size) wakeWhere(state, (entry) => !role || entry.role === role, true);
}

const serviceActive = (operation: ServiceOperationState) => !["completed", "cancelled", "leaving"].includes(operation.status);
const retailActive = (status: string) => !["completed", "cancelled", "abandoned"].includes(status);
const homeType = (state: GameState, employee: EmployeeState) =>
  state.rooms.find((room) => room.id === employee.homeRoomInstanceId)?.roomDefinitionId;

function compatibleCoverage(state: GameState, employee: EmployeeState, other: EmployeeState, context: DomainContext): boolean {
  return other.id !== employee.id && other.staffRoleDefinitionId === employee.staffRoleDefinitionId &&
    isEmployeeAssignedToOperationalRoom(state, other.id, context) &&
    (employee.staffRoleDefinitionId !== "staff.imaging_technician" || homeType(state, other) === homeType(state, employee));
}

export function paidExitWouldLoseCoverage(state: GameState, employee: EmployeeState, context: DomainContext): boolean {
  if (!isEmployeeAssignedToOperationalRoom(state, employee.id, context)) return false;
  const role = employee.staffRoleDefinitionId;
  // For simultaneous intents, the later ID preserves the post. An earlier
  // pending colleague has already put their coverage toward their own exit.
  if (state.employees.some((other) => compatibleCoverage(state, employee, other, context) &&
      (other.resignationNotice?.[1] === undefined ||
       other.resignationNotice[1] === 1 && other.id.localeCompare(employee.id) > 0))) return false;
  if (context.balanceRelease.facility.stageDefinitions.find((stage) => stage.level === state.facilityLevel)
      ?.requiredStaffRoleIds.includes(role)) return true;

  const employeeHome = homeType(state, employee);
  const enabledRooms = new Set(state.rooms.filter(room => isRoomOperationalForFacilityWork(state, room.id, context))
    .map(room => room.roomDefinitionId));
  return SERVICE_INCOME_CATALOG.some((line) => {
    if (!line.operation || state.facilityLevel < line.minimumFacilityLevel) return false;
    const phases = line.operation.phases;
    if (!phases.every(phase => !phase.roomDefinitionId || enabledRooms.has(phase.roomDefinitionId))) return false;
    return phases.some(phase => (phase.staffRoleDefinitionIds.includes(role) &&
      (role !== "staff.imaging_technician" || employeeHome === phase.roomDefinitionId)) ||
      !phase.founderEligible && phase.providerRoleDefinitionIds?.includes(role));
  }) || role === "staff.periop_nurse" && enabledRooms.has("room.periop_recovery") &&
    (enabledRooms.has("room.endoscopy") || enabledRooms.has("room.ambulatory_or"));
}

/** Availability here is for a new assignment only. Existing bindings use their own validity checks. */
export function employeeCanAcceptWork(state: GameState, employee: EmployeeState, context: DomainContext, acceptedAtTick?: number): boolean {
  const notice = employee.resignationNotice;
  if (notice?.[1] === 2) return acceptedAtTick !== undefined && acceptedAtTick < notice[0];
  if (notice?.[1] !== 1) return true;
  const index = indexFor(state);
  const entry = index.pending.get(employee.id);
  if (entry?.protectedCoverage !== undefined) return entry.protectedCoverage;
  const protectedCoverage = paidExitWouldLoseCoverage(state, employee, context);
  if (entry) {
    const pending = new Map(index.pending);
    pending.set(employee.id, { ...entry, protectedCoverage });
    indexes.set(state, { pending, ready: index.ready });
  }
  return protectedCoverage;
}

export function employeeCanStartOptionalWork(employee: EmployeeState): boolean {
  return !employee.resignationNotice?.[1];
}

export function serviceAcceptedAt(state: GameState, operation: ServiceOperationState): number {
  const encounterId = operation.diagnosticPhaseWork?.encounterId ?? (operation.actorKind === "encounter" ? operation.actorId : null);
  if (!encounterId) return operation.createdAtFacilityTick;
  return state.encounters[encounterId]?.waiting.arrivedAtTick ??
    (operation.diagnosticPhaseWork ? state.serviceOperations.find(parent => parent.id === encounterId)?.createdAtFacilityTick : undefined) ??
    operation.createdAtFacilityTick;
}

function liveWork(state: GameState, employee: EmployeeState, context: DomainContext, retainCheckInPost: (employee: EmployeeState) => boolean): Set<string> {
  const work = new Set<string>();
  const id = employee.id;
  const role = employee.staffRoleDefinitionId;
  const cutoff = employee.resignationNotice?.[1] === 2 ? employee.resignationNotice[0] : undefined;
  const hasRelief = cutoff === undefined || state.employees.some(other =>
    compatibleCoverage(state, employee, other, context) && employeeCanAcceptWork(state, other, context));
  const drainCheckIns = !hasRelief && cutoff !== undefined && role === "staff.receptionist" && retainCheckInPost(employee);
  function resourceUsesEmployee(resource: DiagnosticResourceChoice | null | undefined): boolean {
    return !!resource && (resource.employeeIds.includes(id) || resource.provider?.kind === "employee" && resource.provider.employeeId === id);
  }
  function usesPlan(plan: DiagnosticOrderPlan | null | undefined): boolean {
    return !!plan?.phases.some(phase => phase.status !== "completed" && phase.status !== "cancelled" && resourceUsesEmployee(phase.resource));
  }
  function usesResult(result: PendingResult | null | undefined): boolean {
    return !!result && (result.deliveredAtTick === null &&
      (result.imagingTechnicianId === id || result.phlebotomistId === id ||
       result.providerReservation?.kind === "employee" && result.providerReservation.employeeId === id) ||
      usesPlan(result.diagnosticTiming));
  }

  if (employee.training) work.add(id);
  for (const operation of state.serviceOperations) {
    if (!serviceActive(operation)) continue;
    const bound = operation.reservedEmployeeIds.includes(id) ||
      operation.providerReservation?.kind === "employee" && operation.providerReservation.employeeId === id ||
      !!operation.diagnosticPhaseWork?.remainingMinutes && resourceUsesEmployee(operation.diagnosticPhaseWork.resource) ||
      operation.diagnosticPhysicalWork?.phaseBindings.some(binding => resourceUsesEmployee(binding.resource) &&
        !operation.diagnosticPhysicalWork!.phaseWitnesses.some(phase => phase.operationPhaseId === binding.operationPhaseId && phase.completedAtFacilityTick !== null)) ||
      operation.periopNurseAttention?.tasks.some(task => task.completedAtFacilityTick === null && task.employeeId === id) ||
      usesPlan(operation.diagnosticTiming);
    const cohort = !hasRelief && cutoff !== undefined && serviceAcceptedAt(state, operation) < cutoff &&
      (role === "staff.periop_nurse" && operation.periopNurseAttention?.tasks.some(task => task.completedAtFacilityTick === null) ||
       (operation.frozenOperationPhases ?? getServiceIncomeLine(operation.incomeLineId)?.operation?.phases)?.slice(operation.phaseIndex).some(phase =>
         phase.staffRoleDefinitionIds.includes(role) && (role !== "staff.imaging_technician" || phase.roomDefinitionId === homeType(state, employee)) ||
         !phase.founderEligible && phase.providerRoleDefinitionIds?.includes(role)));
    if (bound || cohort) work.add(operation.id);
  }
  for (const encounter of Object.values(state.encounters)) {
    const staged = encounter.stagedResultOrder;
    if (encounter.consult?.closedAtFacilityTick === null && encounter.consult.providerEmployeeId === id ||
        usesResult(encounter.pendingResult) || usesResult(staged?.remainder) ||
        usesPlan(encounter.testOnlyContinuation?.diagnosticTiming) || usesPlan(encounter.terminalTestOrder?.diagnosticTiming) ||
        usesPlan(staged?.diagnosticTiming) || staged?.components.some(component =>
          component.status !== "completed" && component.status !== "cancelled" && usesPlan(component.diagnosticTiming)) ||
        drainCheckIns && encounter.waiting.arrivedAtTick < cutoff &&
          encounter.resolutionReason === null && encounter.checkInStatus !== "checked_in") {
      work.add(encounter.id);
    }
  }
  // A newer result can replace the foreground carrier while accepted work is
  // still live in a prior step. Use the executor's authoritative plan lookup.
  for (const plan of getDiagnosticOrderPlans(state)) if (usesPlan(plan)) work.add(plan.encounterId);
  const managementRound = state.levelFive?.management.round;
  if (state.outsideRadiologyReads?.some(read => read.employeeId === id) ||
      state.environment.glp1AutomationSlots.some(slot => slot.employeeId === id) ||
      managementRound?.employeeId === id && !["expired", "cancelled", "completed"].includes(managementRound.status)) {
    work.add(id);
  }
  for (const operation of state.retailOperations) {
    if (retailActive(operation.status) && operation.servingEmployeeId === id &&
        ["walking_to_outlet", "queued", "purchasing"].includes(operation.status)) work.add(operation.id);
  }
  return work;
}

export function settleEmployeeExits(
  state: GameState,
  context: DomainContext,
  retainCheckInPost: (employee: EmployeeState) => boolean,
  remove: (employee: EmployeeState, cause: 1 | 2) => void,
): void {
  const index = indexes.get(state);
  if (!index?.ready.size) return;
  // No quiet-minute traversal. Recheck the affected employee only at a
  // boundary, new intent, accepted release, or relevant coverage change.
  const ids = [...index.ready].sort((a, b) => a.localeCompare(b));
  indexes.set(state, { pending: index.pending, ready: new Set() });
  for (const id of ids) {
    const employee = state.employees.find(row => row.id === id);
    const cause = employee?.resignationNotice?.[1];
    if (!employee || !cause) { clearPendingEmployeeExit(state, id); continue; }
    if (cause === 1) {
      const protectedCoverage = paidExitWouldLoseCoverage(state, employee, context);
      const current = indexFor(state), entry = current.pending.get(id);
      if (entry) {
        const pending = new Map(current.pending);
        pending.set(id, { ...entry, protectedCoverage });
        indexes.set(state, { pending, ready: current.ready });
      }
      if (protectedCoverage) continue;
    }
    const work = liveWork(state, employee, context, retainCheckInPost);
    if (work.size) {
      const current = indexFor(state), pending = new Map(current.pending);
      pending.set(id, { ...pending.get(id)!, work });
      indexes.set(state, { pending, ready: current.ready });
      continue;
    }
    clearPendingEmployeeExit(state, employee.id);
    remove(employee, cause);
  }
}
