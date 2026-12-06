import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint,
  deserializeGameState, exportGameEvidence, findCareAwareFacilityPath, gameEvidenceDelta, gameReducer,
  findLevelFiveSupportPath, getDoorCells, getEncounterPatientLocation, getFacilityAccessValidation, getRoomCareAnchor,
  getRoomDefinition, getRoomNavigationAnchor, getRoomWaitingAnchors, getRoomNavigableTiles,
  importGameEvidence, pediatricPairAtReservation, pediatricRoomAtPoint, planDiagnosticOrder, PROTOTYPE_DOMAIN_CONTEXT as base,
  reconcileReadingStations, requestPatientAmenityReturn, serializeGameState, startDiagnosticAcquisitionOperation,
  startDiagnosticProcessingOperation, tryStartPatientBathroomTrip, tryStartPatientGardenRest,
  type DomainContext, type GameCommand, type GameState, type GridPoint, type ServiceOperationState,
} from "../src";
import * as exitWork from "../src/door-route-repair";
import * as remodelWork from "../src/room-remodel";
import {
  doorRemodelFixture, EMPLOYEE, EXAM, NORTH, pairedFixture, PATIENT, replacementDoor, routeProblems, SOUTH, travelBound,
} from "./build-mode-door-remodel.fixture";
import { periopFlowFixture } from "./periop-nurse-flow-fixture";
import { advanceSharedSpace, PERIOP_ROOMS, sharedSpaceFixture } from "./periop-shared-working-space-fixture";
import { createLevelFiveStateQaState } from "../../../tests/fixtures/level-five-state";
import { LevelFiveIntegrationJourney } from "../../../tests/fixtures/level-five-integration";
import { addGiftQaVisitor } from "../../../tests/fixtures/level-five-gift-retail";
import { createGiftShopVisitClinic, giftShopId } from "./b022-gift-shop.fixture";
import { createFrozenServiceRouteTiming } from "../src/patient-travel";
import { pending, timingFixture } from "./diagnostic-timing-fixtures";
import { addTrainingEmployee, trainingFixture } from "./employee-training-fixtures";
import {
  apply, executiveRoomId, executiveTarget, inside, levelFiveClinic, levelFiveContext, moveCommand,
  pediatricRoomId, pediatricTarget, pediatricVisit, roomAt, roomGeometryAt, runUntil, translated,
} from "./fixtures/b019-in-use-remodel";

const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const wire = (value: unknown) => JSON.stringify(value);
const pause = (state: GameState, context = base) => state.paused ? state : apply(state, { type: "SET_PAUSED", paused: true }, context);
const operation = (state: GameState, id: string) => state.serviceOperations.find(row => row.id === id)!;
const staff = (state: GameState, id: string) => state.employees.find(row => row.id === id)!;
const external = (state: GameState, id: string) => state.retailExternalActors.find(row => row.id === id)!;
const same = (a: GridPoint | null | undefined, b: GridPoint | null | undefined) => !!(a && b && a.x === b.x && a.y === b.y);
const geometryKeys = new Set(["location", "patientLocation", "path", "pathIndex", "lastMovedAtFacilityTick",
  "childLocation", "parentLocation", "childPath", "parentPath", "endpoint", "patientAnchor", "staffAnchor",
  "patientPath", "employeePaths", "founderPath", "outboundPath", "returnPath", "returnLocation",
  "movementWaitReason", "resourceWaitReason", "standingPoint"]);
const accepted = (actor: unknown) => JSON.parse(JSON.stringify(actor, (key, value) => geometryKeys.has(key) ? undefined : value));

function exactState(actual: GameState, expected: GameState, boundary: string) {
  const left = serializeGameState(actual), right = serializeGameState(expected);
  expect(left === right, `${boundary}: ${bytes(left)} B (${sha(left)}) vs ${bytes(right)} B (${sha(right)})`).toBe(true);
}

function point(actual: GridPoint | null | undefined, expected: GridPoint, label: string) {
  expect(actual, label).toBeTruthy();
  expect(actual!.x, `${label} x`).toBeCloseTo(expected.x, 10);
  expect(actual!.y, `${label} y`).toBeCloseTo(expected.y, 10);
}

function carry(actual: GridPoint | null | undefined, original: GridPoint | null | undefined,
  from: GridPoint, to: GridPoint, label: string) {
  expect(original, `${label} has a command-time body/contact`).toBeTruthy();
  point(actual, translated(original!, from, to), label);
}

function sameLedger(before: GameState, after: GameState) {
  for (const key of ["facilityTick", "paused", "cashCents", "cash", "operatingAccrualSixtiethCents", "clinicalXp",
    "campaignSeed", "randomGeneratorVersion", "schedulerPins", "learningHistories", "reviewIntents", "settlements",
    "serviceOperationSequence", "routineArrivalSequence", "levelFourCompletion", "lateProgression",
    "serviceIncomeReceipts", "retailActorLedgers", "retailOrders", "retailOperationSequence", "nextRoutineArrivalTick", "nextServiceAppointmentTicks",
    "nextFinancialPostingTick"] as const) {
    expect(after[key], key).toEqual(before[key]);
  }
  expect(after.rooms.map(room => room.id)).toEqual(before.rooms.map(room => room.id));
  expect(after.employees.map(row => row.id)).toEqual(before.employees.map(row => row.id));
  expect(after.serviceOperations.map(row => row.id)).toEqual(before.serviceOperations.map(row => row.id));
  expect(after.retailExternalActors.map(row => row.id)).toEqual(before.retailExternalActors.map(row => row.id));
  expect(after.environment.ambientPedestrians).toEqual(before.environment.ambientPedestrians);
  expect(after.levelFive?.management.supplierSavings).toEqual(before.levelFive?.management.supplierSavings);
}

function committed(before: GameState, command: GameCommand, after: GameState) {
  const receipt = after.operationReceipts[command.operationId];
  expect(receipt?.status, `${command.type} ${command.operationId}: ${receipt?.message}`).toBe("applied");
  expect(Object.keys(after.operationReceipts).filter(id => !before.operationReceipts[id])).toEqual([command.operationId]);
  sameLedger(before, after);
  return after;
}

function move(before: GameState, roomId: string, to: GridPoint, context = base) {
  expect(before.paused).toBe(true);
  const command = moveCommand(roomId, to);
  const next = committed(before, command, gameReducer(before, command, context));
  const { x, y, orientation } = roomAt(next, roomId);
  expect({ x, y, orientation }).toEqual({ ...to, orientation: roomAt(before, roomId).orientation });
  expect(next.doors.filter(row => row.roomId === roomId)).toEqual(before.doors.filter(row => row.roomId === roomId));
  return next;
}

function liveService(before: GameState, id: string, roomId: string, context: DomainContext) {
  const op = operation(before, id);
  expect(op.status).toBe("in_service");
  expect(op.phaseEndsAtFacilityTick).toBeGreaterThan(before.facilityTick);
  expect(op.reservedRoomInstanceIds).toContain(roomId);
  expect(inside(op.location, roomAt(before, roomId), context)).toBe(true);
  return op;
}

function carriedService(before: ServiceOperationState, after: ServiceOperationState, from: GridPoint, to: GridPoint) {
  expect(accepted(after)).toEqual(accepted(before));
  carry(after.location, before.location, from, to, before.id);
  if (before.path.length && same(before.path[before.pathIndex], before.location)) {
    point(after.path[after.pathIndex], after.location!, `${after.id} path cursor`);
  }
}

function carriedBedsideContacts(before: ServiceOperationState, after: ServiceOperationState, from: GridPoint, to: GridPoint) {
  for (const task of before.periopNurseAttention?.tasks ?? []) {
    if (!task.standingPoint || task.completedAtFacilityTick !== null) continue;
    const moved = after.periopNurseAttention?.tasks.find(row => row.phaseIndex === task.phaseIndex);
    carry(moved?.standingPoint, task.standingPoint, from, to, `${before.id} phase ${task.phaseIndex} nurse standing point`);
  }
}

function pediatricCarry(before: GameState, next: GameState, to: GridPoint) {
  const first = pediatricVisit(before), second = pediatricVisit(next), from = roomAt(before, pediatricRoomId);
  carriedService(first.patient, second.patient, from, to);
  for (const member of ["parent", "employee"] as const) {
    expect(inside(first[member].location, from, levelFiveContext)).toBe(true);
    expect(accepted(second[member])).toEqual(accepted(first[member]));
    carry(second[member].location, first[member].location, from, to, member);
  }
  expect(accepted(second.family)).toEqual(accepted(first.family));
  carry(second.family.reservation.childLocation, first.family.reservation.childLocation, from, to, "child's reserved treatment contact");
  carry(second.family.reservation.parentLocation, first.family.reservation.parentLocation, from, to, "parent's reserved seat");
}

function phaseSettlement(state: GameState, op: ServiceOperationState, context: DomainContext) {
  const playing = apply(state, { type: "SET_PAUSED", paused: false }, context);
  expect(playing.facilityTick).toBe(state.facilityTick);
  const completed = runUntil(playing, value => !!operation(value, op.id)?.completedAtFacilityTick,
    op.phaseEndsAtFacilityTick! - state.facilityTick + travelBound(state, context), context);
  const result = operation(completed, op.id);
  const acquisition = result.diagnosticTiming?.phases.find(row => row.kind === "acquisition");
  expect(acquisition?.completedAtTick ?? result.completedAtFacilityTick, op.id).toBe(op.phaseEndsAtFacilityTick);
  const receipts = completed.serviceIncomeReceipts.filter(row => row.transactionKey === `income.service-operation.${op.id}.${op.incomeLineId}`);
  expect(receipts).toHaveLength(1);
  return completed;
}

describe("B-019 Stage A care at the Move commit", () => {
  let clinic: GameState;
  beforeAll(() => {
    clinic = levelFiveClinic();
    expect(Object.keys(clinic.learningHistories).length).toBeGreaterThan(0);
    expect(Object.values(clinic.nextServiceAppointmentTicks).some(tick => tick > clinic.facilityTick)).toBe(true);
  });

  it("carries a scheduled pediatric patient, parent, working clinician, and fractional contacts before a minute passes", () => {
    const before = clinic, room = roomAt(before, pediatricRoomId), first = pediatricVisit(before);
    liveService(before, first.patient.id, room.id, levelFiveContext);
    expect(first.family.phase).toBe("in_care");
    expect(first.employee.facilityTask?.kind).toBe("perform_service");
    expect(Number.isInteger(first.patient.location!.x)).toBe(false);
    expect(getFacilityAccessValidation(roomGeometryAt(before, room.id, pediatricTarget), levelFiveContext).valid).toBe(true);
    const next = move(before, room.id, pediatricTarget, levelFiveContext);
    pediatricCarry(before, next, pediatricTarget);
    expect(next.encounters).toEqual(before.encounters);
    phaseSettlement(next, first.patient, levelFiveContext);
  });

  it("retains the running MRI acquisition, reader order, provider and once-only bills", () => {
    const before = clinic, room = roomAt(before, "room.economy.mri"), to = { x: 23, y: 14 };
    const id = before.serviceOperations.find(row => row.status === "in_service" && row.reservedRoomInstanceIds.includes(room.id))!.id;
    const op = liveService(before, id, room.id, levelFiveContext);
    expect(op.diagnosticTiming?.phases.some(phase => phase.kind === "acquisition" && phase.status === "active")).toBe(true);
    expect(op.diagnosticTiming?.phases.some(phase => phase.kind === "interpretation")).toBe(true);
    expect(op.reservedEmployeeIds).toHaveLength(1);
    const worker = staff(before, op.reservedEmployeeIds[0]!);
    expect(worker.facilityTask?.targetId).toBe(op.id);
    expect(inside(worker.location, room, levelFiveContext)).toBe(true);
    expect(getFacilityAccessValidation(roomGeometryAt(before, room.id, to), levelFiveContext).valid).toBe(true);
    const next = move(before, room.id, to, levelFiveContext);
    carriedService(op, operation(next, id), room, to);
    carry(staff(next, worker.id).location, worker.location, room, to, "MRI technologist");
    expect(accepted(staff(next, worker.id))).toEqual(accepted(worker));
    const done = phaseSettlement(next, op, levelFiveContext);
    const completed = operation(done, id), interpretation = completed.diagnosticTiming!.phases.find(row => row.kind === "interpretation")!;
    expect(interpretation.status).toBe("completed");
    expect(interpretation.serviceOperationId).toBeTruthy();
    expect(done.serviceIncomeReceipts.filter(row => row.transactionKey.includes(id))).toHaveLength(2);
  });

  it("translates an accepted adult APP visit through a same-orientation blueprint", () => {
    const ctx = levelFiveContext, initial = createLevelFiveStateQaState("integration-build", ctx);
    const room = roomAt(initial, "room.economy.adult-app");
    const activeVisit = (state: GameState) => state.serviceOperations.find(row =>
      row.status === "in_service" && row.reservedRoomInstanceIds.includes(room.id));
    const playing = apply(initial, { type: "SET_PAUSED", paused: false }, ctx);
    const journey = new LevelFiveIntegrationJourney(ctx, playing);
    const limit = playing.facilityTick + travelBound(playing, ctx);
    while (!activeVisit(journey.state) && journey.state.facilityTick < limit) {
      journey.pump();
      journey.tick();
    }
    const before = pause(journey.state, ctx);
    const visit = activeVisit(before);
    expect(visit, "Adult APP appointment reached accepted work").toBeDefined();
    const op = liveService(before, visit!.id, room.id, ctx);
    const to = { x: 14, y: 16 };
    const command: GameCommand = { type: "APPLY_REMODEL_PLAN", operationId: "b019.translate.app",
      rooms: [{ roomId: room.id, orientation: room.orientation, ...to }] };
    const after = committed(before, command, gameReducer(before, command, levelFiveContext));
    expect(roomAt(after, room.id)).toMatchObject({ ...to, orientation: room.orientation });
    carriedService(op, operation(after, op.id), room, to);
    expect(after.encounters).toEqual(before.encounters);
  });

  it("carries an already checked-in, answer-ready scored encounter without changing the chart or FSRS", () => {
    const fixture = pairedFixture(), ctx = fixture.context;
    const ready = runUntil(fixture.state, state => state.pediatricFamilies?.[fixture.familyId]?.phase === "in_care",
      travelBound(fixture.state, ctx), ctx);
    const before = pause(ready, ctx), room = roomAt(before, "room.peds.exam"), patient = before.encounters[fixture.childId]!;
    expect(patient.lifecycle).toBe("active_action_required");
    expect(patient.assignedRoomInstanceId).toBe(room.id);
    expect(inside(getEncounterPatientLocation(before, patient.id), room, ctx)).toBe(true);
    const to = { x: 39, y: 23 };
    const after = move(before, room.id, to, ctx);
    const carried = after.encounters[patient.id]!;
    expect(accepted(carried)).toEqual(accepted(patient));
    carry(getEncounterPatientLocation(after, patient.id), getEncounterPatientLocation(before, patient.id), room, to, "scored patient");
    expect(after.openChartEncounterId).toBe(before.openChartEncounterId);
    expect(after.attendedEncounterId).toBe(before.attendedEncounterId);
  });

  it("carries a child's and companion's waiting seats but leaves sidewalk and appointment schedules in place", () => {
    const room = roomAt(clinic, "room.economy.pediatric-waiting"), to = { x: 29, y: 15 };
    const initial = Object.values(clinic.pediatricFamilies!).find(row => row.phase === "waiting" && row.reservation?.roomInstanceId === room.id)!;
    const playing = apply(clinic, { type: "SET_PAUSED", paused: false }, levelFiveContext);
    const seated = runUntil(playing, state => same(operation(state, initial.child.id)?.location, initial.reservation!.childLocation) &&
      same(external(state, initial.parentActorId)?.location, initial.reservation!.parentLocation),
    travelBound(clinic, levelFiveContext), levelFiveContext);
    const approachingId = "b019.sidewalk.patient";
    const withArrival = apply(seated, { type: "ADMIT_PATIENT", encounterId: approachingId, patientDisplayName: "Synthetic arriving patient",
      caseId: doorRemodelFixture("queued").encounters[PATIENT]!.frozenCase.id, arrivalClass: "routine" }, levelFiveContext);
    const before = pause(withArrival, levelFiveContext), family = before.pediatricFamilies![initial.id]!;
    const old = family.reservation!, child = operation(before, family.child.id), parent = external(before, family.parentActorId);
    expect(old.childSeatId).toBeTruthy();
    expect(old.parentSeatId).toBeTruthy();
    expect(child.location).toEqual(old.childLocation);
    expect(parent.location).toEqual(old.parentLocation);
    expect(inside(child.location, room, levelFiveContext)).toBe(true);
    expect(inside(parent.location, room, levelFiveContext)).toBe(true);
    const sidewalk = getEncounterPatientLocation(before, approachingId);
    expect(before.encounters[approachingId]!.checkInStatus).not.toBe("checked_in");
    expect(sidewalk?.y).toBe(levelFiveContext.balanceRelease.facility.gridHeight);
    const after = move(before, room.id, to, levelFiveContext), held = after.pediatricFamilies![family.id]!;
    expect(accepted({ ...held, movement: null })).toEqual(accepted({ ...family, movement: null }));
    carriedService(child, operation(after, child.id), room, to);
    carry(external(after, parent.id).location, parent.location, room, to, "waiting parent");
    carry(held.reservation!.childLocation, old.childLocation, room, to, "waiting child seat");
    carry(held.reservation!.parentLocation, old.parentLocation, room, to, "waiting parent seat");
    expect(getEncounterPatientLocation(after, approachingId)).toEqual(sidewalk);
  });

  it("fixture control: unedited pediatric and MRI acquisitions keep their original clocks and single settlements", () => {
    const child = pediatricVisit(clinic).patient;
    const mri = clinic.serviceOperations.find(row => row.status === "in_service" && row.incomeLineId === "income.mri")!;
    phaseSettlement(clinic, child, levelFiveContext);
    phaseSettlement(clinic, mri, levelFiveContext);
  });
});

describe("B-019 Stage A diagnostic travel and work", () => {
  it.each(["outbound", "acquisition", "return"] as const)("keeps a legacy frozen onsite %s leg and translates its unvisited contact", phase => {
    const f = timingFixture(), ctx = f.context, patient = f.encounter;
    const imaging = f.addRoom("room.ultrasound", "staff.imaging_technician").room;
    const origin = roomAt(f.state, patient.assignedRoomInstanceId!);
    const service = ctx.balanceRelease.services.find(row => row.id === "service.ultrasound")!;
    const route = service.routes.find(row => row.id === "route.ultrasound.in_house")!;
    const timing = createFrozenServiceRouteTiming(f.state, ctx, route, new Set([imaging.id]), true)!;
    const frozen = timing.patientTravel!;
    expect(frozen.outboundPath.length).toBeGreaterThan(2);
    expect(frozen.returnPath.length).toBeGreaterThan(2);
    Object.assign(patient, { lifecycle: "active_pending_result", patientLocation: frozen.outboundPath[0], pendingResult: {
      ...pending(), ...timing, routeId: route.id, dueTick: f.state.facilityTick + timing.durationTicks,
    } });
    f.state.serviceAppointmentsEnabled = false;
    // Open the legacy record at the persisted clock for each native leg.
    f.state.facilityTick = phase === "outbound" ? frozen.outboundStartTick :
      phase === "acquisition" ? frozen.outboundArrivalTick : frozen.serviceCompletionTick;
    const before = deserializeGameState(serializeGameState(pause(f.state, ctx)), ctx);
    const room = phase === "return" ? origin : imaging;
    const to = { x: room.x, y: room.y + 1 };
    const oldBody = getEncounterPatientLocation(before, patient.id);
    expect(inside(oldBody, phase === "outbound" ? origin : imaging, ctx)).toBe(true);
    expect(getFacilityAccessValidation(roomGeometryAt(before, room.id, to), ctx).valid).toBe(true);
    const after = move(before, room.id, to, ctx), resumedTravel = after.encounters[patient.id]!.pendingResult!.patientTravel!;
    const actual = getEncounterPatientLocation(after, patient.id);
    if (phase === "acquisition") carry(actual, oldBody, room, to, "legacy patient in the imaging room");
    else expect(actual).toEqual(oldBody);
    expect(resumedTravel.originRoomInstanceId).toBe(frozen.originRoomInstanceId);
    expect(resumedTravel.destinationRoomInstanceId).toBe(frozen.destinationRoomInstanceId);
    if (phase === "return") carry(resumedTravel.returnPath.at(-1), frozen.returnPath.at(-1), room, to, "return to relocated examination");
    else carry(resumedTravel.outboundPath.at(-1), frozen.outboundPath.at(-1), room, to, "relocated imaging endpoint");
    if (phase === "acquisition") {
      expect(resumedTravel.outboundArrivalTick).toBe(frozen.outboundArrivalTick);
      expect(resumedTravel.serviceCompletionTick).toBe(frozen.serviceCompletionTick);
    }
    const playing = apply(after, { type: "SET_PAUSED", paused: false }, ctx);
    const goal = resumedTravel.returnPath.at(-1)!;
    const end = runUntil(playing, state => state.facilityTick >= resumedTravel.serviceCompletionTick &&
      same(getEncounterPatientLocation(state, patient.id), goal), timing.durationTicks + travelBound(after, ctx), ctx);
    expect(getEncounterPatientLocation(end, patient.id)).toEqual(goal);
  });

  const legs = ["departing", "offsite", "returning"] as const;
  const offsiteSnapshots = new Map<typeof legs[number], GameState>();
  let offsiteContext: DomainContext, offsiteId: string;
  beforeAll(() => {
    const f = timingFixture();
    offsiteContext = f.context;
    offsiteId = f.encounter.id;
    const admitted = apply({ ...f.state, encounters: {} }, {
      type: "ADMIT_PATIENT", encounterId: offsiteId, caseId: "case.inguinal-hernia.lifting-bulge",
      patientDisplayName: "Synthetic diagnostic traveller", arrivalClass: "routine",
    }, f.context);
    const encounter = admitted.encounters[offsiteId]!;
    const gate = encounter.frozenCase.decisionNodes[0]?.resultGateAfter;
    if (!gate || encounter.steps[1]?.status !== "locked") throw new Error("The offsite fixture needs an authored result gate and a locked follow-up step.");
    encounter.patientLocation = f.encounter.patientLocation;
    encounter.patientMovement = f.encounter.patientMovement;
    encounter.assignedRoomInstanceId = f.encounter.assignedRoomInstanceId;
    const quote = planDiagnosticOrder(admitted, { orderId: "b019.external", encounterId: offsiteId,
      retainedExternalProtocol: { timingProfileId: "timing.test.mri", mode: "external_patient_visit" },
      patientOrigin: f.encounter.patientLocation!, patientReturnLocation: f.encounter.patientLocation! }, f.context);
    if (quote.kind !== "planned") throw new Error(quote.reason);
    Object.assign(encounter, { lifecycle: "active_pending_result", pendingResult: {
      ...pending(quote.plan), operationId: quote.plan.orderId, durationTicks: quote.plan.careComplete.forecastAtTick,
      gateId: gate.id, resultTypeId: gate.resultTypeId, pendingLabel: gate.pendingLabel, resultNarrative: gate.resultNarrative,
      dueTick: quote.plan.careComplete.forecastAtTick,
    } });
    admitted.serviceAppointmentsEnabled = false;
    let state = apply(admitted, { type: "SET_PAUSED", paused: false }, f.context);
    for (const [i, kind] of ["patient_departure", "retained", "patient_return"].entries()) {
      state = runUntil(state, value => value.encounters[offsiteId]?.pendingResult?.diagnosticTiming?.phases.some(row => row.kind === kind && row.status === "active") ?? false,
        quote.plan.careComplete.forecastAtTick + travelBound(state, f.context) - state.facilityTick, f.context);
      expect(state.encounters[offsiteId]?.pendingResult?.diagnosticTiming?.phases.find(row => row.kind === kind)?.status).toBe("active");
      offsiteSnapshots.set(legs[i]!, pause(state, f.context));
    }
  });

  it.each(legs)("keeps the current diagnostic patient's %s work and original offscreen endpoint", leg => {
    const before = offsiteSnapshots.get(leg)!, patient = before.encounters[offsiteId]!;
    const origin = roomAt(before, "room.fixture.examination"), to = { x: origin.x, y: origin.y + 1 };
    const plan = patient.pendingResult!.diagnosticTiming!, original = getEncounterPatientLocation(before, patient.id);
    const leaving = plan.phases.find(row => row.kind === "patient_departure")!;
    const returning = plan.phases.find(row => row.kind === "patient_return")!;
    const offscreen = leaving.forecast.patientPath.at(-1)!;
    expect(offscreen.x).toBeLessThan(0);
    if (leg === "offsite") expect(original).toBeNull();
    if (leg === "departing") expect(inside(original, origin, offsiteContext)).toBe(true);
    if (leg === "returning") expect(original).toEqual(offscreen);
    const after = move(before, origin.id, to, offsiteContext);
    const moved = after.encounters[patient.id]!.pendingResult!.diagnosticTiming!;
    expect(moved.orderId).toBe(plan.orderId);
    expect(moved.phases.map(row => [row.id, row.status, row.startedAtTick, row.completedAtTick, row.durationMinutes, row.remainingMinutes]))
      .toEqual(plan.phases.map(row => [row.id, row.status, row.startedAtTick, row.completedAtTick, row.durationMinutes, row.remainingMinutes]));
    expect(moved.phases.find(row => row.id === leaving.id)?.forecast.patientPath.at(-1)).toEqual(offscreen);
    const returnPath = moved.phases.find(row => row.id === returning.id)!.forecast.patientPath;
    expect(returnPath[0]).toEqual(offscreen);
    carry(returnPath.at(-1), returning.forecast.patientPath.at(-1), origin, to, "future return destination");
    if (leg === "departing") carry(getEncounterPatientLocation(after, patient.id), original, origin, to, "outbound body");
    else expect(getEncounterPatientLocation(after, patient.id)).toEqual(original);
    if (leg === "returning") {
      const playing = apply(after, { type: "SET_PAUSED", paused: false }, offsiteContext);
      const arrived = runUntil(playing, state => same(getEncounterPatientLocation(state, patient.id), returnPath.at(-1)), travelBound(playing, offsiteContext), offsiteContext);
      expect(getEncounterPatientLocation(arrived, patient.id)).toEqual(returnPath.at(-1));
    }
  });

  it("moves a reading room with an actual in-progress remote interpretation bound to the same desk and employee", () => {
    const f = timingFixture(), ctx = f.context, patient = f.encounter;
    const imaging = f.addRoom("room.ultrasound", "staff.imaging_technician");
    const reading = f.addRoom("room.reading", "staff.radiologist");
    f.state.serviceAppointmentsEnabled = false;
    reconcileReadingStations(f.state);
    const quote = planDiagnosticOrder(f.state, { encounterId: patient.id, orderId: "b019.read", serviceId: "service.ultrasound",
      patientOrigin: imaging.anchor }, ctx);
    if (quote.kind !== "planned") throw new Error(quote.reason);
    const order = quote.plan, source = order.sources[0]!;
    const choice = { version: "test-choice-order.v1" as const, purpose: "terminal" as const, caseId: patient.frozenCase.id,
      nodeId: patient.frozenCase.decisionNodes[0]!.id, questionVariantId: "b019.public", choiceId: "b019.public",
      choiceLabel: source.routeDisplayName, serviceId: source.serviceId!, routeId: source.routeId!,
      routeDisplayName: source.routeDisplayName, externalRemainder: null };
    patient.patientLocation = imaging.anchor;
    const acquired = startDiagnosticAcquisitionOperation(f.state, patient, order, null, "income.ultrasound", choice, ctx)!;
    const physical = operation(f.state, acquired);
    expect(physical.status).toBe("in_service");
    let state = f.state.paused ? apply(f.state, { type: "SET_PAUSED", paused: false }, ctx) : f.state;
    state = runUntil(state, value => operation(value, acquired).status === "completed",
      physical.phaseEndsAtFacilityTick! - state.facilityTick + travelBound(state, ctx), ctx);
    const finished = operation(state, acquired);
    expect(finished.status).toBe("completed");
    const interpreting = order.phases.find(row => row.kind === "interpretation")!;
    for (const witness of finished.diagnosticPhysicalWork!.phaseWitnesses) {
      const binding = finished.diagnosticPhysicalWork!.phaseBindings.find(row => row.operationPhaseId === witness.operationPhaseId)!;
      const phase = order.phases.find(row => row.id === binding.diagnosticPhaseId)!;
      Object.assign(phase, { status: "completed", remainingMinutes: 0, startedAtTick: witness.startedAtFacilityTick,
        completedAtTick: witness.completedAtFacilityTick });
    }
    const readId = startDiagnosticProcessingOperation(state, order, interpreting.id, ctx)!;
    state = runUntil(state, value => operation(value, readId)?.status === "in_service", travelBound(state, ctx), ctx);
    const before = pause(state, ctx), reader = operation(before, readId), room = reading.room, to = { x: room.x, y: room.y + 1 };
    expect(reader).toMatchObject({ status: "in_service", actorKind: "remote", location: null, reservedRoomInstanceIds: [room.id] });
    expect(reader.phaseEndsAtFacilityTick).toBeGreaterThan(before.facilityTick);
    const worker = staff(before, reader.reservedEmployeeIds[0]!);
    expect(inside(worker.location, room, ctx)).toBe(true);
    const after = move(before, room.id, to, ctx);
    expect(accepted(operation(after, readId))).toEqual(accepted(reader));
    carry(staff(after, worker.id).location, worker.location, room, to, "reader at the same desk");
    expect(getEncounterPatientLocation(after, patient.id)).toEqual(getEncounterPatientLocation(before, patient.id));
    const playing = apply(after, { type: "SET_PAUSED", paused: false }, ctx);
    const done = runUntil(playing, value => operation(value, readId).status === "completed", travelBound(playing, ctx), ctx);
    expect(operation(done, readId).completedAtFacilityTick).toBe(reader.phaseEndsAtFacilityTick);
    expect(done.serviceIncomeReceipts.filter(row => row.transactionKey.includes(acquired))).toHaveLength(1);
  });
});

describe("B-019 Stage A peri-op", () => {
  const stages = ["preparation", "procedure with a retained bed", "recovery", "discharge"] as const;
  const snapshots = new Map<typeof stages[number], GameState>();
  let patientId: string;

  beforeAll(() => {
    const fixture = periopFlowFixture(2, 2);
    [patientId] = fixture.admit(1) as [string];
    const op = operation(fixture.state, patientId);
    const bound = op.frozenOperationPhases!.reduce((sum, phase) => sum + phase.durationMinutes, 0)
      + 5 * travelBound(fixture.state);
    for (let minute = 0; minute < bound && snapshots.size < stages.length; minute += 1) {
      const patient = operation(fixture.state, patientId);
      const stage = patient.status === "discharging" ? stages[3] : patient.status === "in_service" ? stages[patient.phaseIndex] : undefined;
      if (stage && !snapshots.has(stage) && patient.periopBedReservation) snapshots.set(stage, pause(structuredClone(fixture.state)));
      fixture.advance();
    }
    expect([...snapshots.keys()]).toEqual(stages);
  });

  it.each(stages)("preserves the bed and patient/companion through %s", stage => {
    const before = snapshots.get(stage)!, op = operation(before, patientId), bed = op.periopBedReservation!;
    const room = roomAt(before, bed.roomInstanceId), to = { x: room.x, y: room.y - 1 };
    const companion = before.retailExternalActors.find(row => row.linkedServiceOperationId === op.id)!;
    expect(companion.procedureCompanion?.waitingReservation?.roomInstanceId).toBe(room.id);
    expect(inside(companion.location, room, base)).toBe(true);
    if (stage === stages[1]) {
      expect(op.status).toBe("in_service");
      expect(op.reservedRoomInstanceIds).toContain("qa.endoscopy.0");
      expect(inside(op.location, roomAt(before, "qa.endoscopy.0"), base)).toBe(true);
      expect(op.reservedRoomInstanceIds).not.toContain(room.id);
    } else {
      expect(inside(op.location, room, base)).toBe(true);
    }
    const alreadyPaid = before.serviceIncomeReceipts.filter(row => row.transactionKey.includes(op.id));
    expect(alreadyPaid).toHaveLength(stage === "discharge" ? 1 : 0);
    expect(getFacilityAccessValidation(roomGeometryAt(before, room.id, to)).valid).toBe(true);

    const after = move(before, room.id, to), moved = operation(after, patientId), movedCompanion = external(after, companion.id);
    expect(accepted(moved)).toEqual(accepted(op));
    carriedBedsideContacts(op, moved, room, to);
    carry(moved.periopBedReservation!.endpoint, bed.endpoint, room, to, "same reserved bed");
    if (stage === stages[1]) {
      expect(moved.location).toEqual(op.location);
      for (const id of op.reservedEmployeeIds) expect(staff(after, id).location).toEqual(staff(before, id).location);
    } else {
      carriedService(op, moved, room, to);
    }
    expect(accepted(movedCompanion)).toEqual(accepted(companion));
    carry(movedCompanion.location, companion.location, room, to, "procedure companion");
    carry(movedCompanion.procedureCompanion!.waitingReservation!.location, companion.procedureCompanion!.waitingReservation!.location,
      room, to, "procedure companion's seat/standing spot");
    let ready = after;
    if (stage === "discharge") {
      const doors = ready.doors.filter(row => row.roomId === room.id);
      for (const door of doors) ready = apply(ready, { type: "REMOVE_DOOR", doorId: door.id });
      refuseResume(ready, getRoomDefinition(room.roomDefinitionId)!.displayName);
      ready = deserializeGameState(serializeGameState(ready));
      const replacement = replacementDoor(ready, room.id, doors);
      ready = apply(ready, { type: "PLACE_DOOR", doorId: replacement.id, roomId: room.id, side: replacement.side, offset: replacement.offset });
    }
    const playing = apply(ready, { type: "SET_PAUSED", paused: false });
    const bound = op.frozenOperationPhases!.reduce((sum, phase) => sum + phase.durationMinutes, 0) + 5 * travelBound(after);
    const end = runUntil(playing, state => operation(state, patientId).status === "completed", bound);
    expect(operation(end, patientId)).toMatchObject({ status: "completed", reservedRoomInstanceIds: [] });
    expect(operation(end, patientId).periopBedReservation).toBeFalsy();
    expect(external(end, companion.id).lifecycle).toBe("departed");
    expect(end.serviceIncomeReceipts.filter(row => row.transactionKey.includes(op.id))).toHaveLength(1);
    expect(wire(operation(end, op.id))).not.toMatch(/waiting for a connected exit route/i);
  });

  it("swaps two occupied peri-op rooms atomically, carrying bedside work and its second nurse en route", () => {
    const fixture = sharedSpaceFixture({ retained: true, midWalk: true, postOp: true });
    const isWalking = (worker: GameState["employees"][number]) => worker.pathIndex < worker.path.length - 1;
    const nurses = (state: GameState) => state.employees.filter(worker => worker.facilityTask?.kind === "periop_attention" &&
      worker.facilityTask.workMinutesRemaining > 0);
    let work = fixture.state;
    for (let minute = 0; minute < fixture.bound; minute += 1) {
      const workers = nurses(work);
      if (workers.some(isWalking) && workers.some(e => !isWalking(e) && e.facilityTask!.startedAtFacilityTick < work.facilityTick)) break;
      work = advanceSharedSpace(work, `b019.${minute}`);
    }
    const before = pause(work), workers = nurses(before), [a, b] = PERIOP_ROOMS.map(id => roomAt(before, id)) as [ReturnType<typeof roomAt>, ReturnType<typeof roomAt>];
    expect(workers.some(isWalking)).toBe(true);
    expect(workers.some(e => !isWalking(e) && e.facilityTask!.startedAtFacilityTick < before.facilityTick)).toBe(true);
    expect([a, b].every(room => fixture.patientIds.some(id => inside(operation(before, id).location, room, base)))).toBe(true);
    const plans = [[a, b], [b, a]] as const;
    const command: GameCommand = { type: "APPLY_REMODEL_PLAN", operationId: "b019.periop.swap",
      rooms: plans.map(([from, to]) => ({ roomId: from.id, x: to.x, y: to.y, orientation: from.orientation })) };
    const after = committed(before, command, gameReducer(before, command));
    for (const [from, to] of plans) {
      expect(roomAt(after, from.id)).toMatchObject({ x: to.x, y: to.y, orientation: from.orientation });
      for (const id of fixture.patientIds) {
        const patient = operation(before, id);
        if (patient.periopBedReservation?.roomInstanceId !== from.id) continue;
        const carried = operation(after, id);
        carriedService(patient, carried, from, to);
        carriedBedsideContacts(patient, carried, from, to);
        carry(carried.periopBedReservation!.endpoint, patient.periopBedReservation.endpoint, from, to, `${id} bed`);
      }
    }
    for (const worker of workers) {
      const moved = staff(after, worker.id), op = operation(before, worker.facilityTask!.targetId!);
      const origin = plans.find(([from]) => inside(worker.location, from, base));
      if (origin) carry(moved.location, worker.location, ...origin, worker.id);
      else expect(moved.location).toEqual(worker.location);
      const destination = plans.find(([from]) => from.id === op.periopBedReservation!.roomInstanceId)!;
      carry(moved.path.at(-1), worker.path.at(-1), ...destination, `${worker.id} bedside work contact`);
      expect(moved.facilityTask).toEqual(worker.facilityTask);
    }
    const family = before.pediatricFamilies![fixture.familyId]!, parent = external(before, family.parentActorId);
    const origin = plans.find(([from]) => inside(parent.location, from, base))!;
    expect(origin).toBeDefined();
    carry(external(after, parent.id).location, parent.location, ...origin, "child's procedure companion");
    expect(accepted(after.pediatricFamilies![family.id])).toEqual(accepted(family));
    const resumed = apply(after, { type: "SET_PAUSED", paused: false });
    const end = runUntil(resumed, state => fixture.patientIds.every(id => operation(state, id).status === "completed"),
      fixture.bound + fixture.patientIds.reduce((sum, id) => sum + operation(before, id).frozenOperationPhases!.reduce((n, phase) => n + phase.durationMinutes, 0), 0));
    for (const id of fixture.patientIds) expect(operation(end, id).status, id).toBe("completed");
  });
});

function refuseResume(state: GameState, name: string, context = base) {
  const command = { type: "SET_PAUSED", paused: false, operationId: "b019.try-resume" } as const;
  const blocked = gameReducer(state, command, context);
  expect.soft(blocked.operationReceipts[command.operationId]?.status, "Resume with an unconnected room").toBe("rejected");
  expect.soft(blocked.operationReceipts[command.operationId]?.message).toContain(name);
  const { operationReceipts: _receipts, events: _events, ...world } = state;
  const { operationReceipts: _blockedReceipts, events: _blockedEvents, ...blockedWorld } = blocked;
  expect(sha(wire(blockedWorld)), "refused resume retains the paused world").toBe(sha(wire(world)));
}

describe("B-019 Stage A door boundaries", () => {
  const target = { x: 26, y: 26 };
  const alternate = { id: "b019.exam.alternate", roomId: EXAM, side: "east", offset: 1, exterior: false } as const;

  it("carries the inside fractional lip of an authored native threshold and leaves the outside lip in world space", () => {
    const before = levelFiveClinic(), room = roomAt(before, executiveRoomId), ctx = levelFiveContext;
    const door = before.doors.find(row => row.roomId === room.id)!;
    const cells = getDoorCells(door, room, getRoomDefinition(room.roomDefinitionId, ctx)!)!;
    const native = findLevelFiveSupportPath(before, room, "executiveChair", cells.outside, ctx)!;
    expect(native.doorId).toBe(door.id);
    const [_, outside, insideLip] = native.path;
    expect(insideLip).toEqual({ x: cells.inside.x, y: cells.inside.y + 0.3 });
    expect(outside).toEqual({ x: cells.outside.x, y: cells.outside.y - 0.3 });
    expect(inside(insideLip, room, ctx)).toBe(true);
    expect(inside(outside, room, ctx)).toBe(false);
    before.environment.founderLocation = insideLip!;
    before.environment.founderActivity = { kind: "walk_to_point", targetId: "b019.native-contact", path: native.path,
      pathIndex: 2, lastMovedAtFacilityTick: before.facilityTick, workMinutesRemaining: 0 };
    const actor = addTrainingEmployee(before, "b019.outside-lip");
    actor.location = outside!;
    actor.path = native.path;
    actor.pathIndex = 1;
    const after = move(before, room.id, executiveTarget, ctx);
    carry(after.environment.founderLocation, insideLip, room, executiveTarget, "founder on the inside threshold");
    expect(staff(after, actor.id).location).toEqual(outside);
    expect(after.environment.founderActivity?.targetId).toBe(before.environment.founderActivity.targetId);
  });

  it("keeps a through-traveller on the hallway while replacing the old door edge with a longer legal detour", () => {
    const before = pause(doorRemodelFixture("inbound")), room = roomAt(before, EXAM);
    const def = getRoomDefinition(room.roomDefinitionId)!;
    const south = getDoorCells(before.doors.find(row => row.id === SOUTH)!, room, def)!;
    const north = getDoorCells(before.doors.find(row => row.id === NORTH)!, room, def)!;
    const employee = staff(before, EMPLOYEE);
    const through = findCareAwareFacilityPath(before, base, south.inside, north.inside, new Set([room.id]));
    expect(through.length).toBeGreaterThan(1);
    expect(through.every(p => inside(p, room, base))).toBe(true);
    Object.assign(employee, { location: south.outside, path: [south.outside, ...through, north.outside], pathIndex: 0, homeRoomInstanceId: null });
    let moved = move(before, room.id, target);
    expect(staff(moved, employee.id).location).toEqual(south.outside);
    for (const id of [SOUTH, NORTH]) moved = apply(moved, { type: "REMOVE_DOOR", doorId: id });
    moved = apply(moved, { type: "PLACE_DOOR", doorId: alternate.id, roomId: room.id, side: alternate.side, offset: alternate.offset });
    const resumed = apply(moved, { type: "SET_PAUSED", paused: false }), travelling = staff(resumed, employee.id);
    expect(travelling.path.at(-1)).toEqual(north.outside);
    expect(travelling.path.length).toBeGreaterThan(employee.path.length);
    expect(travelling.path.slice(travelling.pathIndex).every(p => !inside(p, room, base))).toBe(true);
    const arrival = runUntil(resumed, state => same(staff(state, employee.id).location, north.outside), travelBound(resumed));
    expect(staff(arrival, employee.id).location).toEqual(north.outside);
  });

  it.each(["retained", "deleted"] as const)("reopens a disconnected move with the original door ID %s, then uses the alternate opening", disposition => {
    const before = pause(doorRemodelFixture("inbound", true)), room = roomAt(before, EXAM);
    const patient = before.encounters[PATIENT]!, definition = getRoomDefinition(room.roomDefinitionId)!;
    const oldDoor = before.doors.find(row => row.id === SOUTH)!;
    const oldCells = getDoorCells(oldDoor, room, definition)!;
    expect(patient.patientLocation).toEqual(oldCells.outside);
    expect(patient.patientMovement!.path).toContainEqual(oldCells.inside);
    let next = move(before, room.id, target);
    expect(next.encounters[PATIENT]!.patientLocation).toEqual(patient.patientLocation);
    expect.soft(next.encounters[PATIENT]!.patientMovement?.destinationRoomInstanceId ?? next.encounters[PATIENT]!.queuedCareRoomInstanceId,
      "temporarily disconnected path retains its intended care room").toBe(room.id);
    if (disposition === "deleted") next = apply(next, { type: "REMOVE_DOOR", doorId: SOUTH });
    const opening = deserializeGameState(serializeGameState(next));
    expect(opening).toEqual(next);
    expect(opening.doors.some(row => row.id === SOUTH)).toBe(disposition === "retained");
    expect(getFacilityAccessValidation(opening).unreachableRoomIds).toContain(room.id);
    refuseResume(opening, definition.displayName);

    let connected = apply(opening, { type: "PLACE_DOOR", doorId: alternate.id, roomId: alternate.roomId, side: alternate.side, offset: alternate.offset });
    if (disposition === "retained") {
      // The room is reachable via the new opening, but the invalid wall
      // attachment still needs a deliberate door edit before leaving Build.
      expect(getFacilityAccessValidation(connected).unreachableRoomIds).not.toContain(room.id);
      expect(getFacilityAccessValidation(connected).valid).toBe(false);
      refuseResume(connected, definition.displayName);
      connected = apply(connected, { type: "REMOVE_DOOR", doorId: SOUTH });
    }
    expect(getFacilityAccessValidation(connected).valid).toBe(true);
    expect(connected.facilityTick).toBe(before.facilityTick);
    const playing = apply(connected, { type: "SET_PAUSED", paused: false });
    expect(playing.facilityTick).toBe(before.facilityTick);
    const currentRoom = roomAt(playing, EXAM), endpoint = getRoomCareAnchor(currentRoom, definition, "patient");
    const newDoor = getDoorCells(alternate, currentRoom, definition)!;
    const travel = playing.encounters[PATIENT]!.patientMovement!;
    expect(travel, "the same approaching patient must have a live route through the alternative opening").toBeTruthy();
    expect(travel.path.at(-1)).toEqual(endpoint);
    expect(travel.path.some((p, i) => same(p, newDoor.outside) && same(travel.path[i + 1], newDoor.inside))).toBe(true);
    expect(travel.path).not.toContainEqual(oldCells.inside);
    expect(routeProblems(playing, playing).filter(problem => problem.includes(PATIENT))).toEqual([]);
    const arrived = runUntil(playing, state => same(getEncounterPatientLocation(state, PATIENT), endpoint), travelBound(playing));
    expect(getEncounterPatientLocation(arrived, PATIENT)).toEqual(endpoint);
    expect(wire(arrived.encounters[PATIENT])).not.toMatch(/waiting for a connected exit route/i);
  });

  it("refuses ordinary resume at the same minute after a legal placement severs the only door", () => {
    const before = pause(doorRemodelFixture("empty", true));
    expect(getFacilityAccessValidation(before).valid).toBe(true);
    const moved = move(before, EXAM, target);
    expect(getFacilityAccessValidation(moved).valid).toBe(false);
    refuseResume(moved, "Examination Room");
  });

  it("keeps an assigned room in the checked-in care queue, then walks the same patient to the new destination", () => {
    const before = pause(doorRemodelFixture("queued", true));
    const patient = before.encounters[PATIENT]!;
    expect(patient.queuedCareRoomInstanceId).toBe(EXAM);
    expect(patient.checkInStatus).toBe("checked_in");
    const moved = move(before, EXAM, target);
    expect(moved.encounters[PATIENT]!.queuedCareRoomInstanceId).toBe(EXAM);
    expect(moved.encounters[PATIENT]!.patientLocation).toEqual(patient.patientLocation);
    expect(accepted(moved.encounters[PATIENT])).toEqual(accepted(patient));
    const repaired = apply(apply(moved, { type: "REMOVE_DOOR", doorId: SOUTH }), {
      type: "PLACE_DOOR", doorId: alternate.id, roomId: EXAM, side: alternate.side, offset: alternate.offset,
    });
    const playing = apply(repaired, { type: "SET_PAUSED", paused: false });
    const opened = apply(playing, { type: "OPEN_CHART", encounterId: PATIENT });
    const arrived = runUntil(opened, state => inside(getEncounterPatientLocation(state, PATIENT), roomAt(state, EXAM), base), travelBound(opened));
    expect(inside(getEncounterPatientLocation(arrived, PATIENT), roomAt(arrived, EXAM), base)).toBe(true);
    expect(Object.values(arrived.encounters).filter(row => row.id === PATIENT)).toHaveLength(1);
  });

  it("retains both lanes of an approaching pediatric pair after translating their reserved exam", () => {
    const f = pairedFixture(), before = pause(f.state, f.context), family = before.pediatricFamilies![f.familyId]!;
    const reservation = family.reservation!, room = roomAt(before, reservation.roomInstanceId), to = { x: 39, y: 23 };
    expect(family.movement?.childPath.length).toBeGreaterThan(1);
    expect(family.movement?.parentPath.length).toBeGreaterThan(1);
    expect(inside(before.encounters[f.childId]!.patientLocation, room, f.context)).toBe(false);
    const next = move(before, room.id, to, f.context);
    const moved = next.pediatricFamilies![family.id]!, end = moved.reservation!;
    expect(next.encounters[f.childId]!.patientLocation).toEqual(before.encounters[f.childId]!.patientLocation);
    expect(external(next, family.parentActorId).location).toEqual(external(before, family.parentActorId).location);
    carry(end.childLocation, reservation.childLocation, room, to, "child's unvisited endpoint");
    carry(end.parentLocation, reservation.parentLocation, room, to, "parent's unvisited endpoint");
    let playing = apply(next, { type: "SET_PAUSED", paused: false }, f.context);
    const bound = travelBound(playing, f.context);
    for (let minute = 0; minute < bound && !pediatricPairAtReservation(playing, playing.pediatricFamilies![family.id]!); minute += 1) {
      const previous = playing;
      playing = runUntil(playing, value => value.facilityTick > previous.facilityTick, 1, f.context);
      const childRoom = pediatricRoomAtPoint(playing, f.context, getEncounterPatientLocation(playing, f.childId));
      const parentRoom = pediatricRoomAtPoint(playing, f.context, external(playing, family.parentActorId).location);
      expect(childRoom?.id).toBe(parentRoom?.id);
      expect(routeProblems(previous, playing, f.context)).toEqual([]);
    }
    expect(pediatricPairAtReservation(playing, playing.pediatricFamilies![family.id]!)).toBe(true);
  });
});

describe("B-019 Stage A Gift Shop", () => {
  it.each(["connected", "temporarily detached"] as const)("retains the pay and queue contacts of three accepted shoppers after a %s move", access => {
    const before = createLevelFiveStateQaState("gift-queue", levelFiveContext);
    const room = roomAt(before, giftShopId), to = access === "connected" ? { x: 36, y: 18 } : { x: 31, y: 14 };
    const queue = before.retailOperations;
    expect(queue.map(row => row.giftCheckout?.contactId)).toEqual(["pay", "queue1", "queue2"]);
    expect(queue.every(row => row.status === "walking_to_outlet" && !inside(row.location, room, levelFiveContext))).toBe(true);
    const after = move(before, room.id, to, levelFiveContext);
    expect(getFacilityAccessValidation(after, levelFiveContext).valid).toBe(access === "connected");
    expect(after.retailOperations.map(row => row.id)).toEqual(queue.map(row => row.id));
    for (const op of queue) {
      const carried = after.retailOperations.find(row => row.id === op.id)!;
      expect(carried.status, `${op.id} accepted checkout status: ${carried.cancellationReason ?? ""}`).toBe(op.status);
      expect(carried.giftCheckout?.contactId, op.id).toBe(op.giftCheckout?.contactId);
      const { giftCheckout: _carriedContact, ...carriedWork } = carried;
      const { giftCheckout: _oldContact, ...originalWork } = op;
      expect(accepted(carriedWork), op.id).toEqual(accepted(originalWork));
      expect(carried.location).toEqual(op.location);
      if (access === "connected") carry(carried.path.at(-1), op.path.at(-1), room, to, `${op.giftCheckout!.contactId} destination`);
    }
  });

  it("preserves active payment, a queued shopper, a departure and settled visits through Move, reload and checkout", () => {
    let clinic = createGiftShopVisitClinic();
    const room = roomAt(clinic, giftShopId), to = { x: 31, y: 14 };
    const initial = clinic.retailOperations.filter(row => row.status === "completed");
    expect(initial.length).toBeGreaterThan(0);
    for (const id of ["b019.shopper.pay", "b019.shopper.queue"]) {
      const visitor = addGiftQaVisitor(clinic, id);
      clinic = apply(clinic, { type: "START_RETAIL_PURCHASE", actorId: visitor.id, actorKind: visitor.kind, incomeLineId: "income.gift_shop" });
    }
    const playing = apply(clinic, { type: "SET_PAUSED", paused: false });
    const before = pause(runUntil(playing, state => state.retailOperations.some(row => row.actorId === "b019.shopper.pay" && row.status === "purchasing"),
      travelBound(playing)));
    const pay = before.retailOperations.find(row => row.actorId === "b019.shopper.pay")!;
    const queue = before.retailOperations.find(row => row.actorId === "b019.shopper.queue")!;
    const leaving = before.retailOperations.find(row => row.actorId === "b022.visitor")!;
    expect(pay.status).toBe("purchasing");
    expect(pay.giftCheckout?.contactId).toBe("pay");
    expect(pay.purchaseEndsAtFacilityTick).toBeGreaterThan(before.facilityTick);
    expect(queue.giftCheckout?.contactId).toBe("queue1");
    expect(leaving.status).toBe("leaving");
    expect(inside(pay.location, room, base)).toBe(true);
    const after = move(before, room.id, to);
    const edited = deserializeGameState(serializeGameState(after));
    expect(edited).toEqual(after);
    for (const original of [pay, queue, leaving, ...initial]) {
      const carried = edited.retailOperations.find(row => row.id === original.id)!;
      expect(accepted(carried), original.id).toEqual(accepted(original));
      if (inside(original.location, room, base)) carry(carried.location, original.location, room, to, original.id);
      else expect(carried.location).toEqual(original.location);
      if (original.status === "completed") {
        expect(carried.pathIndex).toBe(original.pathIndex);
        expect(carried.path.length).toBe(original.path.length);
        expect(carried.path[carried.pathIndex]).toEqual(carried.location);
      }
    }
    const resumed = apply(edited, { type: "SET_PAUSED", paused: false });
    const visited = [pay.id, queue.id, leaving.id];
    const end = runUntil(resumed, state => state.retailOperations.filter(row => visited.includes(row.id) && row.status === "completed").length === visited.length,
      travelBound(resumed) + pay.outletDurationMinutes + queue.outletDurationMinutes);
    for (const id of visited) {
      expect(end.retailOperations.find(row => row.id === id)?.status).toBe("completed");
      expect(end.serviceIncomeReceipts.filter(row => row.transactionKey === `income.retail.${id}.income.gift_shop`)).toHaveLength(1);
    }
  });
});

describe("B-019 Stage A occupied support rooms", () => {
  it("keeps the founder's selected chair and a standing wait spot at their translated contacts", () => {
    const ctx = base, id = "b019.waiting";
    let state = apply(trainingFixture(), { type: "PLACE_ROOM", roomDefinitionId: "room.waiting", roomId: id, x: 28, y: 27 });
    state = apply(state, { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: "b019.waiting.hall", x: 32, y: 29 });
    state = apply(state, { type: "PLACE_DOOR", doorId: "b019.waiting.door", roomId: id, side: "east", offset: 1 });
    const room = roomAt(state, id), to = { x: 28, y: 28 };
    const seat = getRoomWaitingAnchors(room, getRoomDefinition(room.roomDefinitionId, ctx)!)[0]!;
    const sitting = apply(state, { type: "SEAT_FOUNDER_IN_CHAIR", roomInstanceId: room.id, location: seat }, ctx);
    const before = pause(runUntil(sitting, value => same(value.environment.founderLocation, seat), travelBound(sitting, ctx), ctx), ctx);
    const waiter = doorRemodelFixture("queued").encounters[PATIENT]!;
    const definition = getRoomDefinition(room.roomDefinitionId, ctx)!;
    const seats = getRoomWaitingAnchors(room, definition);
    const standing = getRoomNavigableTiles(room, definition, state.doors).find(p => !seats.some(chair => same(p, chair)))!;
    expect(inside(standing, room, ctx)).toBe(true);
    Object.assign(waiter, { assignedRoomInstanceId: room.id, queuedCareRoomInstanceId: null, patientLocation: standing,
      waitingDestination: { roomInstanceId: room.id, location: standing, kind: "standing" } });
    before.encounters[waiter.id] = waiter;
    expect(before.environment.founderActivity?.kind).toBe("sit_in_chair");
    expect(before.environment.founderLocation).toEqual(seat);
    expect(before.encounters[waiter.id]!.waitingDestination?.kind).toBe("standing");
    const after = move(before, room.id, to, ctx);
    expect(accepted(after.environment.founderActivity)).toEqual(accepted(before.environment.founderActivity));
    carry(after.environment.founderLocation, seat, room, to, "founder chair body");
    carry(after.environment.founderActivity?.path.at(-1), seat, room, to, "founder chair contact");
    carry(after.encounters[waiter.id]!.waitingDestination?.location, standing, room, to, "standing wait reservation");
    carry(getEncounterPatientLocation(after, waiter.id), getEncounterPatientLocation(before, waiter.id), room, to, "standing patient");
  });

  it("keeps the founder's accepted litter cleanup and translates the litter contact until it is removed once", () => {
    const ctx = levelFiveContext, initial = createLevelFiveStateQaState("economy", ctx);
    const room = roomAt(initial, "room.economy.waiting"), to = { x: 26, y: 29 };
    const location = getRoomNavigationAnchor(room, getRoomDefinition(room.roomDefinitionId, ctx)!);
    const id = "b019.cleanup.litter";
    const play = apply(initial, { type: "SET_PAUSED", paused: false }, ctx);
    const start = { x: 33, y: 26 };
    const walking = apply(play, { type: "MOVE_FOUNDER", destination: start }, ctx);
    const ready = runUntil(walking, value => same(value.environment.founderLocation, start), travelBound(walking, ctx), ctx);
    expect(ready.environment.founderLocation).toEqual(start);
    ready.environment.litterItems.push({ id, roomId: room.id, location, spawnedAtFacilityTick: ready.facilityTick });
    const task = apply(ready, { type: "COLLECT_LITTER", litterId: id }, ctx);
    const before = pause(runUntil(task, value => same(value.environment.founderLocation, location), travelBound(task, ctx), ctx), ctx);
    expect(before.environment.founderActivity).toMatchObject({ kind: "collect_litter", targetId: id });
    expect(before.environment.founderActivity!.workMinutesRemaining).toBeGreaterThan(0);
    const after = move(before, room.id, to, ctx);
    expect(accepted(after.environment.founderActivity)).toEqual(accepted(before.environment.founderActivity));
    carry(after.environment.founderLocation, location, room, to, "founder's live cleanup position");
    carry(after.environment.litterItems.find(item => item.id === id)?.location, location, room, to, "litter target");
    const resumed = apply(after, { type: "SET_PAUSED", paused: false }, ctx);
    const done = runUntil(resumed, state => !state.environment.litterItems.some(item => item.id === id),
      before.environment.founderActivity!.workMinutesRemaining + 1, ctx);
    expect(done.environment.litterItems.some(item => item.id === id)).toBe(false);
    expect(done.environment.founderLitterCleanups).toBe(before.environment.founderLitterCleanups + 1);
  });

  it.each(["clean_room", "repair_room"] as const)("carries the native %s worker, target and remaining work", kind => {
    let state = trainingFixture();
    const workingRoom = kind === "clean_room" ? "room.evs_closet" : "room.maintenance_workshop";
    const workTarget = kind === "clean_room" ? "room.test.training" : "b019.repair.target";
    for (let y = 20; y <= 24; y += 1) {
      state = apply(state, { type: "PLACE_ROOM", roomId: `b019.work.hall.${y}`, roomDefinitionId: "room.hallway", x: 32, y });
    }
    const place = (id: string, definition: string, y: number) => {
      const width = getRoomDefinition(definition)!.width;
      state = apply(state, { type: "PLACE_ROOM", roomId: id, roomDefinitionId: definition, x: 32 - width, y });
      state = apply(state, { type: "PLACE_DOOR", doorId: `door.${id}`, roomId: id, side: "east", offset: 1 });
    };
    place("b019.worker.office", workingRoom, 20);
    if (kind === "repair_room") {
      state = apply(state, { type: "SELL_ROOM", roomId: "room.test.training" });
      place(workTarget, "room.pharmacy", 24);
      roomAt(state, workTarget).maintenance = { status: "due", completedUses: 8, dueAtFacilityTick: 0, outOfServiceAtFacilityTick: 0, appliedUseKeys: ["b019.synthetic-use"] };
    } else {
      roomAt(state, workTarget).cleanliness = 39;
    }
    const worker = addTrainingEmployee(state, "b019.active.worker", kind === "clean_room" ? "staff.evs_worker" : "staff.repair_person", "b019.worker.office");
    const ready = runUntil(state, value => {
      const e = staff(value, worker.id);
      return e.facilityTask?.kind === kind && e.facilityTask.targetId === workTarget && e.facilityTask.workMinutesRemaining > 0 &&
        same(e.location, e.path.at(-1));
    }, travelBound(state));
    const before = pause(ready), room = roomAt(before, workTarget), original = staff(before, worker.id), task = original.facilityTask!;
    expect(task).toMatchObject({ kind, targetId: room.id });
    expect(inside(original.location, room, base)).toBe(true);
    const to = { x: room.x, y: room.y + 1 };
    const after = move(before, room.id, to);
    expect(staff(after, worker.id).facilityTask).toEqual(task);
    carry(staff(after, worker.id).location, original.location, room, to, "support worker");
    carry(staff(after, worker.id).path.at(-1), original.path.at(-1), room, to, "work contact");
    const resumed = apply(after, { type: "SET_PAUSED", paused: false });
    const finished = runUntil(resumed, value => staff(value, worker.id).facilityTask?.targetId !== room.id, Math.ceil(task.workMinutesRemaining) + 1);
    if (kind === "clean_room") expect(roomAt(finished, room.id).cleanliness).toBeGreaterThan(room.cleanliness!);
    else expect(roomAt(finished, room.id).maintenance?.status).toBe("operational");
  });

  it("keeps a paid trainee seated at the same place and completes the original upgrade", () => {
    const state = trainingFixture(), id = "b019.trainee";
    addTrainingEmployee(state, id);
    const enrolled = apply(state, { type: "TRAIN_EMPLOYEE", employeeId: id });
    const before = pause(runUntil(enrolled, value => staff(value, id).training?.stage === "training", travelBound(enrolled)));
    const worker = staff(before, id), training = worker.training!;
    const room = roomAt(before, training.roomInstanceId!), to = { x: room.x, y: room.y + 1 };
    expect(training).toMatchObject({ stage: "training", placeId: expect.any(String) });
    expect(training.paidAmount).toBeGreaterThan(0);
    expect(inside(worker.location, room, base)).toBe(true);
    const after = move(before, room.id, to), seated = staff(after, id);
    expect(seated.training).toEqual(training);
    carry(seated.location, worker.location, room, to, "trainee seat");
    const resumed = apply(after, { type: "SET_PAUSED", paused: false });
    const done = runUntil(resumed, value => staff(value, id).trainingLevel === training.targetLevel,
      training.remainingMinutes + travelBound(resumed));
    expect(staff(done, id).trainingLevel).toBe(training.targetLevel);
    expect(done.cashCents).toBe(after.cashCents);
  });

  it("retains an assigned employee's paid departure to training and their home after moving it", () => {
    const state = levelFiveClinic(), ctx = levelFiveContext;
    const employee = state.employees.find(candidate => candidate.homeRoomInstanceId === executiveRoomId)!;
    state.cash = 100_000; state.cashCents = 10_000_000;
    const started = apply(apply(state, { type: "SET_PAUSED", paused: false }, ctx), { type: "TRAIN_EMPLOYEE", employeeId: employee.id }, ctx);
    const before = pause(runUntil(started, value => {
      const worker = staff(value, employee.id);
      return worker.training?.stage === "walking_to_training" && !inside(worker.location, roomAt(value, executiveRoomId), ctx);
    }, travelBound(started, ctx), ctx), ctx);
    const old = staff(before, employee.id);
    expect(old.homeRoomInstanceId).toBe(executiveRoomId);
    expect(old.training?.stage).toBe("walking_to_training");
    expect(inside(old.location, roomAt(before, executiveRoomId), ctx)).toBe(false);
    const after = move(before, executiveRoomId, executiveTarget, ctx), worker = staff(after, employee.id);
    expect(worker.location).toEqual(old.location);
    expect(worker.training).toEqual(old.training);
    expect(worker.homeRoomInstanceId).toBe(old.homeRoomInstanceId);
  });

  it("moves the Executive mid-round without repricing the accepted work or applying terms twice", () => {
    const ctx = levelFiveContext, state = createLevelFiveStateQaState("executive", ctx);
    const playing = state.paused ? apply(state, { type: "SET_PAUSED", paused: false }, ctx) : state;
    const working = runUntil(playing, value => value.levelFive?.management.round?.status === "working", 150, ctx);
    const before = pause(working, ctx), round = before.levelFive!.management.round!;
    expect(round.status).toBe("working");
    expect(round.remainingWorkMinutes).toBeGreaterThan(0);
    expect(round.reservedContactId).toBeTruthy();
    const room = roomAt(before, round.officeRoomInstanceId), executive = staff(before, round.employeeId);
    expect(inside(executive.location, room, ctx)).toBe(true);
    const after = move(before, room.id, executiveTarget, ctx);
    expect(after.levelFive!.management.round).toEqual(round);
    expect(accepted(after.retailOperations)).toEqual(accepted(before.retailOperations));
    carry(staff(after, executive.id).location, executive.location, room, executiveTarget, "working executive seat");
    const resumed = apply(after, { type: "SET_PAUSED", paused: false }, ctx);
    const done = runUntil(resumed, value => value.levelFive!.management.round!.status === "completed", round.remainingWorkMinutes + 1, ctx);
    expect(done.levelFive!.management.round).toMatchObject({ id: round.id, status: "completed", effects: round.effects,
      effectsAppliedAtFacilityTick: done.facilityTick });
    const oneLater = runUntil(done, () => false, 1, ctx);
    expect(oneLater.levelFive!.management.round).toEqual(done.levelFive!.management.round);
  });

  it("keeps a real supplier stock quote on a reserved purchase and settles that price once", () => {
    const ctx = levelFiveContext, clinic = createLevelFiveStateQaState("gift-suppliers", ctx);
    clinic.giftRetailDemand!.nextOpportunityAtFacilityTick = Number.MAX_SAFE_INTEGER;
    const playing = clinic.paused ? apply(clinic, { type: "SET_PAUSED", paused: false }, ctx) : clinic;
    const done = runUntil(playing, state => state.levelFive?.management.round?.status === "completed", 150, ctx);
    expect(done.levelFive!.management.round?.status).toBe("completed");
    const visitor = addGiftQaVisitor(done, "b019.stock.shopper");
    const before = pause(apply(done, { type: "START_RETAIL_PURCHASE", actorKind: visitor.kind, actorId: visitor.id, incomeLineId: "income.gift_shop" }, ctx), ctx);
    const purchase = before.retailOperations.find(row => row.actorId === visitor.id)!;
    expect(purchase.executiveStock?.reductionPercent).toBeGreaterThan(0);
    expect(purchase.status).toBe("walking_to_outlet");
    const after = move(before, executiveRoomId, executiveTarget, ctx);
    expect(after.retailOperations.find(row => row.id === purchase.id)).toEqual(purchase);
    const resumed = apply(after, { type: "SET_PAUSED", paused: false }, ctx);
    const receiptKey = `income.retail.${purchase.id}.${purchase.incomeLineId}`;
    const paid = runUntil(resumed, state => state.serviceIncomeReceipts.some(row => row.transactionKey === receiptKey),
      travelBound(resumed, ctx) + purchase.outletDurationMinutes, ctx);
    const receipts = paid.serviceIncomeReceipts.filter(row => row.transactionKey === receiptKey);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.stockCost).toBe(purchase.executiveStock!.costCents / 100);
  });

  it.each(["bathroom", "garden"] as const)("carries a real %s visit while retaining the return spot and dwell clock", kind => {
    const ctx = levelFiveContext, state = levelFiveClinic();
    const patient = doorRemodelFixture("queued").encounters[PATIENT]!, waiting = roomAt(state, "room.economy.waiting");
    const returnTarget = getRoomWaitingAnchors(waiting, getRoomDefinition(waiting.roomDefinitionId, ctx)!)[0]!;
    Object.assign(patient, { assignedRoomInstanceId: waiting.id, queuedCareRoomInstanceId: null, patientLocation: returnTarget,
      waitingDestination: { roomInstanceId: waiting.id, location: returnTarget, kind: "chair" } });
    state.encounters[patient.id] = patient;
    const start = kind === "bathroom" ? tryStartPatientBathroomTrip : tryStartPatientGardenRest;
    expect(start(state, "encounter", patient.id, ctx)).toBe(true);
    const original = state.patientAmenityTrips!.find(row => row.actorId === patient.id)!;
    const room = roomAt(state, original.amenityKind === "bathroom" ? original.bathroomRoomInstanceId : original.gardenRoomInstanceId);
    const play = apply(state, { type: "SET_PAUSED", paused: false }, ctx);
    const before = pause(runUntil(play, value => value.patientAmenityTrips!.some(row => row.id === original.id && row.status === "using_amenity"),
      travelBound(state, ctx), ctx), ctx);
    const trip = before.patientAmenityTrips!.find(row => row.id === original.id)!;
    expect(trip.status).toBe("using_amenity");
    expect(trip.dwellEndsAtFacilityTick).toBeGreaterThan(before.facilityTick);
    expect(trip.returnTarget).toEqual(returnTarget);
    const to = kind === "bathroom" ? { x: 29, y: 29 } : { x: 37, y: 17 };
    const moved = move(before, room.id, to, ctx);
    const carried = moved.patientAmenityTrips!.find(row => row.id === trip.id)!;
    expect(accepted(carried)).toEqual(accepted(trip));
    carry(moved.encounters[patient.id]!.patientLocation, before.encounters[patient.id]!.patientLocation, room, to, "using amenity");
    expect(carried.returnTarget).toEqual(returnTarget);
    const resumed = apply(moved, { type: "SET_PAUSED", paused: false }, ctx);
    expect(requestPatientAmenityReturn(resumed, "encounter", patient.id, ctx)).toBe(true);
    const returned = runUntil(resumed, value => !value.patientAmenityTrips!.some(row => row.id === trip.id), travelBound(resumed, ctx), ctx);
    expect(returned.encounters[patient.id]!.patientLocation).toEqual(returnTarget);
    expect(returned.patientAmenityTrips!.some(row => row.id === trip.id)).toBe(false);
  });

  it("carries an actual inspector's observation point, identity and remaining hold into the first resumed minute", () => {
    const before = levelFiveClinic(), ctx = levelFiveContext, room = roomAt(before, "room.economy.bathroom"), to = { x: 29, y: 29 };
    const actors = (state: GameState) => state.levelFive!.inspectionPresentation.actors;
    const inspector = actors(before).find(row => row.phase === "observing" && inside(row.location, room, ctx))!;
    expect(inspector?.phase).toBe("observing");
    expect(Number.isInteger(inspector.location!.x)).toBe(false);
    const after = move(before, room.id, to, ctx), carried = actors(after).find(row => row.id === inspector.id)!;
    expect(accepted(carried)).toEqual(accepted(inspector));
    carry(carried.location, inspector.location, room, to, "inspector on the same room-relative floor contact");
    const resumed = apply(after, { type: "SET_PAUSED", paused: false }, ctx);
    const minute = runUntil(resumed, () => false, 1, ctx);
    expect(actors(minute).filter(row => row.id === inspector.id)).toHaveLength(1);
    expect(actors(minute).find(row => row.id === inspector.id)?.stillId).toBe(inspector.stillId);
  });
});

function reopenEvidence(checkpoint: ReturnType<typeof createGameEvidenceCheckpoint>) {
  return importGameEvidence(JSON.parse(wire(checkpoint.snapshot)), JSON.parse(wire(exportGameEvidence(checkpoint))));
}

function savedFields(value: unknown, path = "", fields = new Set<string>()) {
  if (Array.isArray(value)) {
    for (const entry of value) savedFields(entry, `${path}[]`, fields);
  } else if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      // The existing bounded receipt/event records are the edit bookkeeping.
      if (!path && (key === "operationReceipts" || key === "events")) continue;
      const location = path ? `${path}.${key}` : key;
      fields.add(location);
      savedFields(entry, location, fields);
    }
  }
  return fields;
}

describe("B-019 Stage A save and work budgets", () => {
  it.each(["connected", "temporarily disconnected"] as const)("reopens an in-service %s move and restores the exact bytes with LIFO evidence Undo", access => {
    const before = levelFiveClinic(), snapshot = createGameEvidenceCheckpoint(before);
    const to = access === "connected" ? pediatricTarget : { x: 26, y: 17 };
    const command = moveCommand(pediatricRoomId, to, "b019.evidence.move");
    const first = applyGameEvidenceCommand(snapshot, command, levelFiveContext);
    const moved = committed(before, command, first.state);
    expect(getFacilityAccessValidation(moved, levelFiveContext).valid).toBe(access === "connected");
    pediatricCarry(before, moved, to);
    expect(deserializeGameState(serializeGameState(moved), levelFiveContext)).toEqual(moved);
    expect(reopenEvidence(first.checkpoint)).toEqual(moved);
    const retry = applyGameEvidenceCommand(first.checkpoint, command, levelFiveContext);
    expect(retry).toMatchObject({ replayed: true, appendedEvidence: [] });
    exactState(retry.state, moved, "duplicated command cannot re-carry");
    const door = before.doors.find(row => row.roomId === pediatricRoomId)!;
    const removal = applyGameEvidenceCommand(first.checkpoint, { type: "REMOVE_DOOR", doorId: door.id, operationId: "b019.evidence.door" }, levelFiveContext);
    expect(removal.state.operationReceipts["b019.evidence.door"]?.status).toBe("applied");
    const undoDoor = applyGameEvidenceBuildUndo(removal.checkpoint, moved, "b019.evidence.undo-door");
    exactState(reopenEvidence(undoDoor.checkpoint), moved, "first Undo returns the moved clinic and door");
    const undoMove = applyGameEvidenceBuildUndo(undoDoor.checkpoint, before, "b019.evidence.undo-move");
    exactState(undoMove.state, before, "second Undo returns the opening");
    exactState(reopenEvidence(undoMove.checkpoint), before, "export/import second Undo");
    expect(undoMove.checkpoint.evidence.records.slice(0, removal.checkpoint.evidence.records.length)).toEqual(removal.checkpoint.evidence.records);
    for (const [undo, id] of [[undoDoor, "b019.evidence.door"], [undoMove, command.operationId]] as const) {
      expect(undo.appendedEvidence).toContainEqual(expect.objectContaining({ kind: "build-reversion",
        value: expect.objectContaining({ revertedOperationId: id, status: "reverted" }) }));
    }
    const newEvidence = undoMove.checkpoint.evidence.records.slice(snapshot.evidence.records.length);
    expect(newEvidence.map(row => row.kind).filter(kind => !["operation", "event", "transition", "build-reversion"].includes(kind))).toEqual([]);
  });

  it.each(["Executive control", "busy pediatric"] as const)("keeps the Level 5 serialized shape and exact Undo bytes through three moves of the %s", scenario => {
    const before = levelFiveClinic(), opening = createGameEvidenceCheckpoint(before);
    let checkpoint = opening, gameSizes: number[] = [], journalSizes: number[] = [];
    const original = serializeGameState(before);
    const roomId = scenario === "Executive control" ? executiveRoomId : pediatricRoomId;
    const destination = scenario === "Executive control" ? executiveTarget : pediatricTarget;
    const control = apply(before, { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: "b019.size.control", x: 0, y: 0 }, levelFiveContext);
    const expectedFields = new Set([...savedFields(JSON.parse(original)), ...savedFields(JSON.parse(serializeGameState(control)))]);
    console.info("B019 bytes opening", { game: bytes(original), evidence: bytes(wire(exportGameEvidence(opening))) });
    for (let i = 0; i < 3; i += 1) {
      const command = moveCommand(roomId, destination, `b019.size.${i}`);
      const result = applyGameEvidenceCommand(checkpoint, command, levelFiveContext);
      const moved = committed(before, command, result.state);
      const movedText = serializeGameState(moved);
      expect([...savedFields(JSON.parse(movedText))].filter(key => !expectedFields.has(key)), "extra durable fields or path slots").toEqual([]);
      expect(Object.keys(staff(moved, "employee.m9.executive")).sort()).toEqual(Object.keys(staff(before, "employee.m9.executive")).sort());
      gameSizes.push(bytes(movedText));
      expect(deserializeGameState(movedText, levelFiveContext)).toEqual(moved);
      expect(reopenEvidence(result.checkpoint)).toEqual(moved);
      const duplicate = applyGameEvidenceCommand(result.checkpoint, command, levelFiveContext);
      expect(duplicate).toMatchObject({ replayed: true, appendedEvidence: [] });
      exactState(duplicate.state, moved, "both published copies of the same command");
      const undo = applyGameEvidenceBuildUndo(result.checkpoint, before, `b019.size.undo.${i}`);
      exactState(undo.state, before, `exact Move/Undo iteration ${i}`);
      exactState(reopenEvidence(undo.checkpoint), before, `exact reopened Move/Undo iteration ${i}`);
      journalSizes.push(bytes(wire(gameEvidenceDelta(checkpoint, result.checkpoint))));
      checkpoint = undo.checkpoint;
    }
    expect(gameSizes).toEqual(Array(gameSizes.length).fill(gameSizes[0]));
    console.info("B019 bytes moved/undo", { gameSizes, restoredGame: bytes(original), journalSizes,
      resumedGame: bytes(serializeGameState(apply(before, { type: "SET_PAUSED", paused: false }, levelFiveContext))) });
  });

  it("does no remodel or exit-repair work on ordinary Level 5 ticks after a committed edit and Undo", () => {
    const before = levelFiveClinic(), opening = createGameEvidenceCheckpoint(before);
    const remodel = vi.spyOn(remodelWork, "applyRoomRemodel");
    const repair = vi.spyOn(exitWork, "reconcileDoorRoutes");
    const counts = () => [remodel.mock.calls.length, repair.mock.calls.length];
    const reset = () => { remodel.mockClear(); repair.mockClear(); };
    try {
      const replay = (initial: GameState) => {
        const resumed = apply(initial, { type: "SET_PAUSED", paused: false }, levelFiveContext);
        const onResume = counts();
        reset();
        const warm = runUntil(resumed, () => false, 36, levelFiveContext);
        const state = runUntil(warm, () => false, 60, levelFiveContext);
        return { state, onResume, ticks: counts() };
      };
      const untouched = replay(before);
      reset();
      const command = moveCommand(executiveRoomId, executiveTarget, "b019.tick-control");
      const edit = applyGameEvidenceCommand(opening, command, levelFiveContext);
      committed(before, command, edit.state);
      const onEdit = counts();
      expect(onEdit[0], "spy observes the actual Move command").toBe(1);
      expect(onEdit[1]).toBeLessThanOrEqual(1);
      reset();
      const moved = replay(edit.state);
      expect(Math.max(...moved.onResume)).toBeLessThanOrEqual(1);
      expect(moved.ticks).toEqual(untouched.ticks);
      reset();
      const undo = applyGameEvidenceBuildUndo(edit.checkpoint, before, "b019.tick-control.undo");
      const onUndo = counts();
      expect(Math.max(...onUndo)).toBeLessThanOrEqual(1);
      reset();
      const restored = replay(undo.state);
      expect(Math.max(...restored.onResume)).toBeLessThanOrEqual(1);
      expect(restored.ticks).toEqual(untouched.ticks);
      expect(restored.ticks).toEqual([0, 0]);
      exactState(restored.state, untouched.state, "same fixed ticks and RNG results after Undo");
      console.info("B019 remodel/exit counts", { onEdit, onUndo, beforeResume: untouched.onResume, movedResume: moved.onResume, restoredResume: restored.onResume,
        beforeTicks: untouched.ticks, movedTicks: moved.ticks, restoredTicks: restored.ticks, end: restored.state.facilityTick, game: bytes(serializeGameState(restored.state)) });
    } finally {
      remodel.mockRestore(); repair.mockRestore();
    }
  });

  it("atomically rejects protected, colliding, out-of-bounds, unknown and duplicate translation steps", () => {
    const before = levelFiveClinic(), a = roomAt(before, executiveRoomId), b = roomAt(before, pediatricRoomId);
    const front = before.rooms.find(room => room.roomDefinitionId === "room.front_desk")!;
    const step = (room: typeof a, target: GridPoint) => ({ roomId: room.id, orientation: room.orientation, x: target.x, y: target.y });
    for (const [i, rooms] of [
      [step(a, executiveTarget), step(front, { x: 0, y: 0 })],
      [step(a, a), step(b, a)],
      [step(a, executiveTarget), step(b, { x: -1, y: 5 })],
      [step(a, executiveTarget), { ...step(b, pediatricTarget), roomId: "missing" }],
      [step(a, executiveTarget), step(a, { x: 28, y: 19 })],
    ].entries()) {
      const id = `b019.invalid.${i}`;
      const next = gameReducer(before, { type: "APPLY_REMODEL_PLAN", operationId: id, rooms }, levelFiveContext);
      expect(next.operationReceipts[id]?.status).toBe("rejected");
      exactState({ ...next, operationReceipts: before.operationReceipts, events: before.events }, before, `atomic rejection ${i}`);
      expect(next.doors.find(row => row.exterior)).toEqual(before.doors.find(row => row.exterior));
    }
    for (const [i, [room, to]] of ([[front, { x: 0, y: 0 }], [b, { x: -1, y: 5 }], [a, b]] as const).entries()) {
      const command = moveCommand(room.id, to, `b019.invalid.move.${i}`);
      const next = gameReducer(before, command, levelFiveContext);
      expect(next.operationReceipts[command.operationId]?.status).toBe("rejected");
      exactState({ ...next, operationReceipts: before.operationReceipts, events: before.events }, before, `rejected Move ${i}`);
    }
  });
});
