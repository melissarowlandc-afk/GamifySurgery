import {
  getBuildExitAccessValidation, getFunctionalScheduledAmbulatoryOperationCapacity, hasOutstandingDiagnosticWork,
  PROTOTYPE_DOMAIN_CONTEXT as context, type GameState, type ServiceOperationState,
} from "../src";
import {
  check, hireStaff, operatingRoom, operatingRoomPlacement, orDoor, orNurse, periopNurse, roster, routineOr, surgeon, surgicalWing,
  type ForsClinic,
} from "./fors-eight-ors.fixture";

export const mriRoom = "forecast.mri";
export const mri = "income.mri";
const imagingTechnician = "staff.imaging_technician";
const queueSize = 2;
export type OrCount = 4 | 8;

export function routineVisits(state: GameState) {
  return state.serviceOperations.filter(operation => operation.incomeLineId === routineOr);
}

export function runningOrs(state: GameState) {
  return routineVisits(state).filter(operation => operation.status === "in_service" &&
    operation.frozenOperationPhases?.[operation.phaseIndex]?.roomDefinitionId === operatingRoom &&
    (operation.phaseEndsAtFacilityTick ?? 0) > state.facilityTick);
}

export function waitingForOr(state: GameState) {
  return routineVisits(state).filter(operation => operation.status === "waiting_for_next_phase" &&
    operation.frozenOperationPhases?.[operation.phaseIndex + 1]?.roomDefinitionId === operatingRoom);
}

export function mriVisit(state: GameState): ServiceOperationState {
  const operation = state.serviceOperations.find(row => row.incomeLineId === mri);
  check(operation, "The MRI admission must exist.");
  return operation;
}

export function saturatedOrClinic(count: OrCount) {
  const clinic = surgicalWing({ offices: true });
  for (let index = 0; index < count; index++) {
    const placement = operatingRoomPlacement(index);
    clinic.apply(placement);
    clinic.connect(placement.roomId, orDoor);
  }
  clinic.build(mriRoom, "room.mri", { x: 52, y: 19 }, { side: "north", offset: 1 });
  hireStaff(clinic, orNurse, count);
  hireStaff(clinic, periopNurse, 8);
  hireStaff(clinic, surgeon, 8);
  hireStaff(clinic, imagingTechnician, 1);
  check(getBuildExitAccessValidation(clinic.state, context).valid, "All rooms must be reachable.");
  check(getFunctionalScheduledAmbulatoryOperationCapacity(clinic.state, context) === count, "All OR teams must be operational.");
  clinic.apply({ type: "SET_PAUSED", paused: false });

  // Admit through the real capacity and arrival gate. Both arms carry the
  // same two accepted visitors in excess of the operating capacity.
  const target = count + queueSize;
  const admission = { type: "START_SERVICE_OPERATION", incomeLineId: routineOr, actorKind: "visitor" } as const;
  for (let minute = 0; minute < 220; minute++) {
    while (routineVisits(clinic.state).length < target && clinic.command(admission)?.status === "applied") {}
    if (runningOrs(clinic.state).length === count && waitingForOr(clinic.state).length === queueSize) return clinic;
    clinic.tick();
  }
  throw new Error("The fixture never reached all operating clocks with two ready OR patients: " +
    JSON.stringify(routineVisits(clinic.state).map(({ status, phaseIndex, phaseEndsAtFacilityTick, cancellationReason }) =>
      ({ status, phaseIndex, phaseEndsAtFacilityTick, cancellationReason }))));
}

export function startMri(clinic: ForsClinic) {
  clinic.apply({ type: "START_SERVICE_OPERATION", incomeLineId: mri, actorKind: "visitor" });
  const { diagnosticTiming } = mriVisit(clinic.state);
  check(diagnosticTiming && hasOutstandingDiagnosticWork(diagnosticTiming), "MRI must have an outstanding diagnostic order.");
}

export function editMriDoor(clinic: ForsClinic) {
  const tick = clinic.state.facilityTick;
  clinic.apply({ type: "SET_PAUSED", paused: true });
  clinic.apply({ type: "REMOVE_DOOR", doorId: mriRoom + ".north.1" });
  check(!getBuildExitAccessValidation(clinic.state, context).valid, "Removing the only MRI door must make access invalid.");
  clinic.connect(mriRoom, { side: "north", offset: 2 });
  clinic.apply({ type: "SET_PAUSED", paused: false });
  check(clinic.state.facilityTick === tick, "A paused door edit must not advance clinical time.");
}

export function replaceAvailablePeriopNurse(clinic: ForsClinic) {
  const booked = new Set(clinic.state.serviceOperations.flatMap(operation => operation.reservedEmployeeIds));
  const previous = roster(clinic.state, periopNurse).find(employee => !booked.has(employee.id));
  check(previous, "A Peri-op nurse must be available for replacement.");
  clinic.apply({ type: "FIRE_EMPLOYEE", employeeId: previous.id });
  const employeeId = "forecast.periop.replacement";
  clinic.apply({ type: "HIRE_STAFF", employeeId, staffRoleDefinitionId: periopNurse });
  return { previous: previous.id, employeeId };
}
