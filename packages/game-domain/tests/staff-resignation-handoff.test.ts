import { describe, expect, it, vi } from "vitest";
import {
  createInitialGameState, gameReducer, getEmployeeEffectiveMorale, isEmployeeAssignedToOperationalRoom,
  getCurrentQuestion, getDiagnosticOrderPlans, getEmployeeDiscussions,
  type DiagnosticOrderPlan, type DiagnosticResourceChoice, type GameState, type PendingResult,
  type ServiceIncomeReceipt, type ServiceOperationState,
} from "../src";
import * as randomness from "../src/randomness";
import { PERIOP_ROOMS, samePoint, sharedSpaceFixture, type SharedSpaceFixture } from "./periop-shared-working-space-fixture";
import {
  advance, apply, context, day, hire, legacySave, member, native, nextService, occupySharedBedside, paidSeed, person,
  quietClinic, roleOf, until, wage, wing,
} from "./staff-welfare.fixture";

const nurseRole = "staff.periop_nurse";
const evs = "staff.evs_worker";
const tech = "staff.imaging_technician";
const peer = "synthetic.staff.coverage";
const isHere = (state: GameState, id = person) => state.employees.some(employee => employee.id === id);
const quitEvents = (state: GameState) => state.events.filter(event => event.type === "staff_quit");
const settledAtHome = (state: GameState, id = person) => {
  const employee = member(state, id);
  return employee.pathIndex >= employee.path.length - 1 && isEmployeeAssignedToOperationalRoom(state, id, context);
};
const service = (state: GameState, id: string) => state.serviceOperations.find(operation => operation.id === id)!;
const live = (operation: ServiceOperationState) => !["completed", "cancelled", "leaving"].includes(operation.status);
const quitAt = context.balanceRelease.insolvency.employeeQuittingThreshold;
const unpaidLoss = context.balanceRelease.insolvency.moraleDecayPerPosting;

function optionalStaff(label: string, rooms: string[] = []): GameState {
  const state = quietClinic(label);
  wing(state, ["evs_closet", ...rooms]);
  return until(hire(state, evs), day, candidate => settledAtHome(candidate), "EVS arrival");
}

function paidSnapshot(state: GameState, moods: Readonly<Record<string, number>>, boundary = 2 * day, notice = 0) {
  const saved = legacySave(state, { tick: boundary - 1, moods });
  saved.staffWelfareStartedAtTick = 0;
  for (const id of Object.keys(moods)) {
    const employee = member(saved, id);
    employee.resignationNotice = [notice];
    // A grandfathered long-serving employee was already present at notice.
    employee.hiredAtFacilityTick = 0;
  }
  return saved;
}

function unpaidSnapshot(state: GameState, ids: readonly string[], mood = quitAt + unpaidLoss) {
  return native(legacySave(state, { cashCents: 0, nextPosting: state.facilityTick + 1,
    moods: Object.fromEntries(ids.map(id => [id, mood])) }));
}

const paidWarningRows = (state: GameState) => ({
  warnings: state.events.filter(event => event.type === "staff_departure_risk"),
  cadence: Object.keys(state.alertHumor.conditionLastEmittedTicks).filter(key => /staff[.-].*(depart|resign)/i.test(key)),
});

describe("paid notice, recovery and daily chance", () => {
  it("opens a single mid-shift notice at 55, keeps payroll funded and never re-rolls between eligible shift boundaries", () => {
    const clinic = optionalStaff("mid-shift-notice");
    const role = roleOf(clinic);
    const cut = role.minimumSalaryPerExpenseInterval;
    const noticeTick = clinic.facilityTick;
    const eligible = Math.ceil(noticeTick / day) * day + 2 * day;
    const before = native(legacySave(clinic, { moods: { [person]: 55 +
      (role.salaryPerExpenseInterval - cut) / role.salaryAdjustmentStep * role.moralePerSalaryStep } }));
    const noWarning = wage(native(legacySave(before, { moods: { [person]: member(before).morale + 1 } })), cut);
    expect(getEmployeeEffectiveMorale(noWarning, member(noWarning))).toBe(56);
    expect(member(noWarning).resignationNotice).toBeUndefined();
    let state = wage(before, cut);
    expect(getEmployeeEffectiveMorale(state, member(state))).toBe(55);
    expect(member(state).resignationNotice).toEqual([noticeTick]);
    const existingRows = paidWarningRows(state);
    const integer = vi.spyOn(randomness, "deterministicInteger");
    const random = vi.spyOn(randomness, "createDeterministicRandom");
    const draws = () => [...integer.mock.calls, ...random.mock.calls].filter(call => call[1] === "staff_welfare_resignations");
    try {
      state = advance(state, eligible - 1 - state.facilityTick);
      expect(state.cashCents).toBeGreaterThan(0);
      expect(member(state).resignationNotice).toEqual([noticeTick]);
      expect(paidWarningRows(state)).toEqual(existingRows);
      expect(draws()).toHaveLength(0);
      state = apply(native(state), { type: "SET_PAUSED", paused: true, operationId: "welfare.notice.pause" });
      state = apply(state, { type: "SET_SIMULATION_SPEED", speed: 4, operationId: "welfare.notice.fast" });
      state = apply(state, { type: "ADVANCE_TICK", advancedAtRealMs: state.createdAtRealMs + 86_400_000, operationId: "welfare.notice.paused-tick" });
      expect(state.facilityTick).toBe(eligible - 1);
      expect(member(state).resignationNotice).toEqual([noticeTick]);
      expect(draws()).toHaveLength(0);
      state = apply(state, { type: "SET_PAUSED", paused: false, operationId: "welfare.notice.resume" });
      const slow = apply(native(state), { type: "SET_SIMULATION_SPEED", speed: 1, operationId: "welfare.notice.slow" });
      const atFast = advance(state);
      const atSlow = advance(slow);
      expect(quitEvents(atFast)).toEqual(quitEvents(atSlow));
      expect(atFast.employees).toEqual(atSlow.employees);
      expect(paidWarningRows(atFast)).toEqual(existingRows);
    } finally { integer.mockRestore(); random.mockRestore(); }
  });

  it("uses 10% at 26–45 and 25% at 25 across independent fixed seeds, with no risk above 45", () => {
    const clinic = optionalStaff("population");
    const count = 480;
    for (const [mood, lower, upper] of [[46, 0, 0], [45, 25, 73], [26, 25, 73], [25, 87, 153]] as const) {
      const start = paidSnapshot(clinic, { [person]: mood });
      let departures = 0;
      for (let index = 0; index < count; index++) {
        const after = advance({ ...start, campaignSeed: `welfare.population.${index}` });
        expect(after.cashCents).toBeGreaterThan(0);
        if (!isHere(after) || member(after).resignationNotice?.[1] === 1) departures++;
      }
      expect.soft(departures, `${mood}% morale across ${count} fixed single-boundary continuations`).toBeGreaterThanOrEqual(lower);
      expect.soft(departures).toBeLessThanOrEqual(upper);
    }
  });

  it("counts two full unhappy shifts after a mid-shift notice even for a staffed, funded employee already in the risk band", () => {
    const clinic = optionalStaff("full-grace");
    const notice = clinic.facilityTick;
    const eligible = Math.ceil(notice / day) * day + 2 * day;
    const earlier = paidSnapshot(clinic, { [person]: 40 }, eligible - day, notice);
    earlier.campaignSeed = paidSeed([person], notice, eligible - day);
    const before = advance(earlier);
    expect(isHere(before)).toBe(true);
    expect(quitEvents(before)).toHaveLength(0);
    expect(member(before).resignationNotice).toEqual([notice]);
    const final = paidSnapshot(clinic, { [person]: 40 }, eligible, notice);
    final.campaignSeed = paidSeed([person], notice, eligible);
    const after = advance(final);
    expect(after.cashCents).toBeGreaterThan(0);
    expect(isHere(after)).toBe(false);
    expect(quitEvents(after)).toHaveLength(1);
  });

  it("retains a failed roll's notice, persists a successful busy intent and cancels it only on a genuine catch-up", () => {
    let state = optionalStaff("sticky", ["training"]);
    state = apply(state, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.sticky.training" });
    state = until(state, day, candidate => member(candidate).training?.stage === "training", "paid training in progress");
    const before = paidSnapshot(state, { [person]: 40 });
    member(before).training!.lastProgressAtFacilityTick = before.facilityTick;
    before.campaignSeed = paidSeed([person], 0, 2 * day, false);
    const failed = advance(before);
    expect(quitEvents(failed)).toHaveLength(0);
    expect(member(failed).resignationNotice).toEqual([0]);
    before.campaignSeed = paidSeed([person], 0, 2 * day);
    const pending = advance(before);
    expect(quitEvents(pending)).toHaveLength(0);
    expect(member(pending).resignationNotice).toEqual([0, 1]);
    const restored = native(pending);
    const stillLeaving = advance(restored, 3);
    expect(member(stillLeaving).resignationNotice).toEqual([0, 1]);
    expect(member(stillLeaving).training?.paidAmount).toBe(member(state).training?.paidAmount);
    const same = wage(stillLeaving, member(stillLeaving).salaryPerExpenseInterval);
    expect(member(same).resignationNotice).toEqual([0, 1]);
    const rescued = wage(same, roleOf(same).maximumSalaryPerExpenseInterval);
    expect(member(rescued).resignationNotice?.[1]).toBeUndefined();
    if (getEmployeeEffectiveMorale(rescued, member(rescued)) <= 55) {
      expect(member(rescued).resignationNotice).toEqual([rescued.facilityTick]);
    }
    const graduated = until(rescued, day, candidate => member(candidate).trainingLevel > 1, "retained training completion");
    expect(isHere(graduated)).toBe(true);
    expect(quitEvents(graduated)).toHaveLength(0);
  });

  it.each([52, 55])("lets real praise take %i above the unhappy threshold, renews grace and clears it at 60", initialMood => {
    let clinic = optionalStaff(`praise-${initialMood}`);
    const role = roleOf(clinic);
    if (initialMood === 52) clinic = wage(clinic, role.salaryPerExpenseInterval + role.salaryAdjustmentStep);
    const oldBoundary = 2 * day;
    const saved = legacySave(clinic, { tick: oldBoundary - day / 10, moods: { [person]: initialMood } });
    saved.staffWelfareStartedAtTick = 0;
    saved.campaignSeed = paidSeed([person], 0, oldBoundary);
    member(saved).resignationNotice = [0];
    let state = apply(saved, { type: "PRAISE_EMPLOYEE", employeeId: person, operationId: "welfare.notice.praise" });
    state = until(state, day, candidate => member(candidate).lastPraisedAtFacilityTick !== null, "Founder praise");
    expect(getEmployeeEffectiveMorale(state, member(state))).toBe(initialMood + context.balanceRelease.environment.praiseMoraleBonus);
    if (initialMood === 55) {
      expect(member(state).resignationNotice).toBeUndefined();
    } else {
      expect(member(state).resignationNotice?.[1]).toBeUndefined();
      const relapse = wage(state, role.minimumSalaryPerExpenseInterval);
      expect(getEmployeeEffectiveMorale(relapse, member(relapse))).toBeLessThanOrEqual(45);
      expect(member(relapse).resignationNotice).toEqual([relapse.facilityTick]);
      state = advance(native(relapse), oldBoundary - relapse.facilityTick);
      expect(quitEvents(state)).toHaveLength(0);
      expect(isHere(state)).toBe(true);
      expect(member(state).resignationNotice).toEqual([relapse.facilityTick]);
    }
  });

  it.each(["coffee_kiosk", "staff_break"])("clears an isolated paid warning through real %s recovery", room => {
    const clinic = optionalStaff(`recovery-${room}`, [room]);
    const saved = legacySave(clinic, { tick: day - 1, moods: { [person]: room === "staff_break" ? 55 : 58 } });
    saved.staffWelfareStartedAtTick = 0;
    member(saved).resignationNotice = [saved.facilityTick];
    let state: GameState = advance(saved);
    if (room === "staff_break") {
      state = until(state, day, candidate => member(candidate).lastBreakAtFacilityTick !== null, "completed recovery break");
    }
    expect(getEmployeeEffectiveMorale(state, member(state))).toBeGreaterThanOrEqual(60);
    expect(member(state).resignationNotice).toBeUndefined();
    const later = advance(native(state), 1, "recovered-shift");
    expect(isHere(later)).toBe(true);
    expect(quitEvents(later)).toHaveLength(0);
  });
});

describe("paid coverage and actual departures", () => {
  it("retains a paid singleton Pharmacist and one nurse when both compatible nurses intend to leave", () => {
    const single = quietClinic("protected-singleton");
    wing(single, ["pharmacy"]);
    const staffed = until(hire(single, "staff.pharmacist"), day, candidate => settledAtHome(candidate), "pharmacist arrival");
    const pharmacist = paidSnapshot(staffed, { [person]: 40 });
    pharmacist.campaignSeed = paidSeed([person], 0, 2 * day);
    const retained = advance(pharmacist);
    expect(isHere(retained)).toBe(true);
    expect(settledAtHome(retained)).toBe(true);
    expect(quitEvents(retained)).toHaveLength(0);

    let clinic = quietClinic("simultaneous-coverage");
    wing(clinic, ["examination", "periop_recovery", "endoscopy"]);
    clinic = hire(hire(clinic, nurseRole), nurseRole, peer);
    clinic = hire(clinic, "staff.endoscopy_nurse", "synthetic.endoscopy.nurse");
    clinic = until(clinic, day, candidate => candidate.employees.every(employee => settledAtHome(candidate, employee.id)), "periop arrivals");
    const collateral = paidSnapshot(clinic, { [person]: 40, [peer]: 40 });
    collateral.campaignSeed = paidSeed([person, peer], 0, 2 * day);
    const after = advance(collateral, 2);
    const nurses = after.employees.filter(employee => employee.staffRoleDefinitionId === nurseRole);
    expect(nurses.map(employee => employee.id)).toEqual([person]); // sorted ID "coverage" leaves first
    expect(isEmployeeAssignedToOperationalRoom(after, person, context)).toBe(true);
    expect(quitEvents(after)).toHaveLength(1);
  });

  it("protects the X-ray post from a paid departure when the other technician only covers ultrasound", () => {
    let clinic = quietClinic("modality-posts");
    wing(clinic, ["examination", "xray", "imaging_control", "ultrasound"]);
    clinic = hire(hire(clinic, tech), tech, peer);
    clinic = until(clinic, day, candidate => settledAtHome(candidate) && settledAtHome(candidate, peer), "imaging arrivals");
    const xray = clinic.rooms.find(room => room.roomDefinitionId === "room.xray")!;
    const ultrasound = clinic.rooms.find(room => room.roomDefinitionId === "room.ultrasound")!;
    const covered = clinic.employees.find(employee => employee.homeRoomInstanceId === xray.id)!;
    expect(clinic.employees.map(employee => employee.homeRoomInstanceId)).toEqual(expect.arrayContaining([xray.id, ultrasound.id]));
    const state = paidSnapshot(clinic, { [covered.id]: 40 });
    state.campaignSeed = paidSeed([covered.id], 0, 2 * day);
    const retained = advance(state);
    expect(isHere(retained, covered.id)).toBe(true);
    expect(quitEvents(retained)).toHaveLength(0);
    const accepted = nextService(retained, "income.xray", "protected-modality");
    const acquired = until(accepted.state, day, candidate => service(candidate, accepted.id).reservedEmployeeIds.includes(covered.id), "protected X-ray desk does work");
    expect(service(acquired, accepted.id).reservedEmployeeIds).toContain(covered.id);
  });

  it("rechecks a seeded paid departure at release when the last compatible replacement has gone", () => {
    let clinic = quietClinic("paired-coverage");
    wing(clinic, ["examination", "periop_recovery", "endoscopy", "training"]);
    clinic = hire(hire(hire(clinic, nurseRole), nurseRole, peer), "staff.endoscopy_nurse", "synthetic.endoscopy.cover");
    clinic = until(clinic, day, candidate => candidate.employees.every(row => settledAtHome(candidate, row.id)), "compatible nurses at home");
    clinic = apply(clinic, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.coverage.training" });
    clinic = until(clinic, day, candidate => member(candidate).training?.stage === "training", "bound paid session");
    const opening = paidSnapshot(clinic, { [person]: 40 });
    opening.campaignSeed = paidSeed([person], 0, 2 * day);
    member(opening).training!.lastProgressAtFacilityTick = opening.facilityTick;
    const pending = advance(opening);
    expect(member(pending).resignationNotice).toEqual([0, 1]);
    const fireSpare = (state: GameState, label: string) => apply(state,
      { type: "FIRE_EMPLOYEE", employeeId: peer, operationId: `welfare.coverage.${label}` });
    const release = (state: GameState) => until(state, day, candidate => !isHere(candidate) || member(candidate).training === null, "original training returns");
    const withCover = until(pending, day, candidate => !isHere(candidate), "paid exit with compatible coverage");
    expect(isHere(withCover)).toBe(false);
    expect(quitEvents(withCover)).toHaveLength(1);
    for (const branch of [advance(fireSpare(opening, "before-roll")), fireSpare(pending, "before-release")]) {
      const protectedState = advance(release(branch));
      expect(isHere(protectedState)).toBe(true);
      expect(isEmployeeAssignedToOperationalRoom(protectedState, person, context)).toBe(true);
      expect(quitEvents(protectedState)).toHaveLength(0);
    }
  });

  it("lets a sole optional support worker resign with payroll funded", () => {
    const start = optionalStaff("optional-exit");
    const paid = paidSnapshot(start, { [person]: 40 });
    paid.campaignSeed = paidSeed([person], 0, 2 * day);
    const rolled = advance(paid);
    expect(!isHere(rolled) || member(rolled).resignationNotice?.[1] === 1, "funded optional worker's eligible intent").toBe(true);
    const voluntary = until(rolled, day - 1, state => !isHere(state), "funded optional resignation within the eligible shift");
    expect(voluntary.cashCents).toBeGreaterThan(0);
    expect(quitEvents(voluntary)).toHaveLength(1);
    expect(quitEvents(voluntary)[0]!.definitionId).not.toBe("alert.staff.quit-insolvency");
  });

  it("keeps the deterministic unpaid threshold and exactly one cash-cause exit across native reload", () => {
    const start = optionalStaff("cash-threshold-control");
    const above = advance(unpaidSnapshot(start, [person], quitAt + unpaidLoss + 1));
    expect(isHere(above)).toBe(true);
    expect(getEmployeeEffectiveMorale(above, member(above))).toBe(quitAt + 1);
    const at = advance(unpaidSnapshot(start, [person]));
    expect(isHere(at)).toBe(false);
    expect(quitEvents(advance(native(at), context.balanceRelease.economy.postingIntervalMinutes))).toEqual([
      expect.objectContaining({ definitionId: "alert.staff.quit-insolvency" }),
    ]);
  });
});

function liveReferences(state: GameState, employeeId: string): string[] {
  const refs: string[] = [];
  const record = (label: string, ...ids: (string | null | undefined)[]) => { if (ids.includes(employeeId)) refs.push(label); };
  const providerId = (provider: DiagnosticResourceChoice["provider"] | undefined) => provider?.kind === "employee" ? provider.employeeId : null;
  const resource = (label: string, binding?: DiagnosticResourceChoice | null) => {
    if (binding) record(label, ...binding.employeeIds, providerId(binding.provider));
  };
  const plan = (label: string, diagnostic?: DiagnosticOrderPlan) => {
    for (const phase of diagnostic?.phases ?? []) {
      if (phase.status !== "completed" && phase.status !== "cancelled") resource(`${label}/${phase.id}`, phase.resource);
    }
  };
  const pending = (label: string, pendingResult: PendingResult | null | undefined) => {
    if (pendingResult?.deliveredAtTick === null) record(label, pendingResult.imagingTechnicianId, pendingResult.phlebotomistId, providerId(pendingResult.providerReservation));
    plan(label, pendingResult?.diagnosticTiming);
  };
  for (const operation of state.serviceOperations.filter(live)) {
    record(operation.id, ...operation.reservedEmployeeIds, providerId(operation.providerReservation));
    if (operation.diagnosticPhaseWork?.remainingMinutes) resource(operation.id, operation.diagnosticPhaseWork.resource);
    for (const binding of operation.diagnosticPhysicalWork?.phaseBindings ?? []) {
      if (!operation.diagnosticPhysicalWork!.phaseWitnesses.some(phase => phase.operationPhaseId === binding.operationPhaseId && phase.completedAtFacilityTick !== null)) {
        resource(`${operation.id}/${binding.operationPhaseId}`, binding.resource);
      }
    }
    for (const task of operation.periopNurseAttention?.tasks ?? []) if (task.completedAtFacilityTick === null) record(operation.id, task.employeeId);
    plan(operation.id, operation.diagnosticTiming);
  }
  for (const encounter of Object.values(state.encounters)) {
    const { id, consult, testOnlyContinuation, terminalTestOrder, stagedResultOrder } = encounter;
    if (consult?.closedAtFacilityTick === null) record(`${id}/consult`, consult.providerEmployeeId);
    pending(`${id}/pending`, encounter.pendingResult);
    plan(`${id}/continuation`, testOnlyContinuation?.diagnosticTiming);
    plan(`${id}/terminal`, terminalTestOrder?.diagnosticTiming);
    plan(`${id}/staged`, stagedResultOrder?.diagnosticTiming);
    pending(`${id}/remainder`, stagedResultOrder?.remainder);
    for (const component of stagedResultOrder?.components ?? []) {
      if (component.status !== "completed" && component.status !== "cancelled") plan(`${id}/${component.componentId}`, component.diagnosticTiming);
    }
  }
  for (const read of state.outsideRadiologyReads ?? []) record(`reading/${read.stationId}`, read.employeeId);
  for (const slot of state.environment.glp1AutomationSlots) record(`GLP/${slot.suiteRoomInstanceId}`, slot.employeeId);
  for (const operation of state.retailOperations) {
    if (["completed", "cancelled", "abandoned"].includes(operation.status)) continue;
    if (operation.actorKind === "employee") record(`${operation.id}/shopper`, operation.actorId);
    if (["walking_to_outlet", "queued", "purchasing"].includes(operation.status)) record(`${operation.id}/serving`, operation.servingEmployeeId);
  }
  for (const discussion of Object.values(state.employeeDiscussions ?? {})) {
    const active = !["resolved", "resolved_summary_available", "cancelled"].includes(discussion.lifecycle);
    if (active || state.openEmployeeDiscussionId === discussion.id || state.environment.pendingFounderConsult?.targetId === discussion.id ||
      state.environment.founderActivity?.targetId === discussion.id) record(discussion.id, discussion.employeeId);
  }
  const management = state.levelFive?.management;
  if (management?.activeTerms) record("executive terms", management.activeTerms.employeeId);
  if (management?.round?.completedAtFacilityTick === null) record("executive round", management.round.employeeId);
  for (const activity of [state.environment.founderActivity, state.environment.suspendedFounderActivity]) {
    if (activity?.kind === "praise_employee") record("Founder praise", activity.targetId);
  }
  return refs;
}

function receiptDelta(opening: GameState, completed: GameState, relevant: (receipt: ServiceIncomeReceipt) => boolean) {
  const previous = new Map(opening.serviceIncomeReceipts.map(receipt => [receipt.transactionKey, receipt]));
  const current = new Map(completed.serviceIncomeReceipts.map(receipt => [receipt.transactionKey, receipt]));
  for (const [key, receipt] of previous) expect(current.get(key)).toEqual(receipt);
  return completed.serviceIncomeReceipts.filter(receipt => relevant(receipt) && !previous.has(receipt.transactionKey));
}

function orderCharges(opening: GameState, completed: GameState, order: DiagnosticOrderPlan) {
  const operations = new Set(order.phases.map(phase => phase.serviceOperationId));
  return receiptDelta(opening, completed, receipt => receipt.actorId === order.encounterId ||
    receipt.transactionKey.startsWith(`income.diagnostic-read.${order.orderId}.`) ||
    completed.serviceOperations.some(operation => operations.has(operation.id) &&
      receipt.transactionKey === `income.service-operation.${operation.id}.${operation.incomeLineId}`))
    .map(receipt => [receipt.incomeLineId, receipt.grossAmount, receipt.stockCost, receipt.netCashDelta]);
}

const bedside = (state: GameState, row: SharedSpaceFixture["initialTasks"][number]) =>
  service(state, row.id).periopNurseAttention!.tasks.find(task => task.phaseIndex === row.phaseIndex)!;

function careProgress(fixture: SharedSpaceFixture, opening: GameState) {
  const work = new Map<string, number>();
  const boundAt = new Map<string, number>();
  const beds = new Map(fixture.initialTasks.map(row => [row.id, service(opening, row.id).periopBedReservation]));
  const old = fixture.initialTasks[0]!;
  const young = fixture.initialTasks[2]!;
  let youngerWhileBlocked = false;
  let olderAfterClear = false;
  let procedures = 0;
  const observe = (before: GameState, after: GameState) => {
    expect(after.facilityTick - before.facilityTick).toBe(1);
    const claimed = (snapshot: GameState) => snapshot.retailExternalActors.some(actor => actor.lifecycle !== "departed" &&
      (samePoint(actor.location, fixture.blockedPoint) || samePoint(actor.path.at(-1), fixture.blockedPoint))) ||
      snapshot.employees.some(employee => employee.facilityTask?.kind === "periop_attention" && employee.facilityTask.targetId !== old.id &&
        samePoint(employee.location, fixture.blockedPoint));
    const nurseMinutes = new Map<string, number>();
    for (const row of fixture.initialTasks) {
      const oldTask = bedside(before, row), task = bedside(after, row);
      const operation = service(after, row.id);
      expect(task.readyAtFacilityTick).toBe(row.ready);
      expect(task.durationMinutes).toBe(row.duration);
      expect(operation.createdAtFacilityTick).toBe(row.created);
      if (task.remainingMinutes > 0) expect(operation.periopBedReservation).toEqual(beds.get(row.id));
      if (task.employeeId && !boundAt.has(row.id)) boundAt.set(row.id, after.facilityTick);
      const elapsed = oldTask.remainingMinutes - task.remainingMinutes;
      expect(elapsed).toBeGreaterThanOrEqual(0);
      expect(elapsed).toBeLessThanOrEqual(1);
      if (elapsed) {
        const employee = task.employeeId ?? oldTask.employeeId;
        const point = task.standingPoint ?? oldTask.standingPoint;
        expect([before, after].some(snapshot => snapshot.employees.some(worker => worker.id === employee &&
          worker.staffRoleDefinitionId === nurseRole && samePoint(worker.location, point)) &&
          samePoint(service(snapshot, row.id).location, beds.get(row.id)?.endpoint) &&
          !snapshot.retailExternalActors.some(actor => actor.lifecycle !== "departed" && samePoint(actor.location, point)))).toBe(true);
        nurseMinutes.set(employee!, (nurseMinutes.get(employee!) ?? 0) + elapsed);
        expect(nurseMinutes.get(employee!)).toBe(1);
        work.set(row.id, (work.get(row.id) ?? 0) + elapsed);
        if (row.id === young.id && claimed(before) && bedside(before, old).remainingMinutes === old.remaining) youngerWhileBlocked = true;
        if (row.id === old.id && !claimed(after)) olderAfterClear = true;
      }
      if (task.completedAtFacilityTick !== null) {
        expect(task.startedAtFacilityTick).not.toBeNull();
        expect(work.get(row.id)).toBe(row.remaining);
      }
      if (operation.status === "in_service" && (operation.frozenOperationPhases?.[operation.phaseIndex]?.roomDefinitionId === "room.endoscopy" ||
        operation.frozenOperationPhases?.[operation.phaseIndex]?.roomDefinitionId === "room.ambulatory_or")) procedures++;
    }
  };
  return { observe, work, get procedures() { return procedures; },
    witness: () => ({ youngerWhileBlocked, olderAfterClear, clearBeds: [boundAt.get(young.id), boundAt.get(fixture.patientIds[3]!)] }) };
}

function accounting(state: GameState) {
  return { cashCents: state.cashCents, expenses: state.totalOperatingExpenses, incomes: state.serviceIncomeReceipts,
    cards: JSON.stringify(state.learningHistories), intents: state.reviewIntents };
}

describe("accepted work drains before exit", () => {
  it.each([
    ["ultrasound", tech, "income.ultrasound", "visitor"],
    ["phlebotomy", "staff.phlebotomist", "income.collection", "visitor"],
    ["laboratory", "staff.laboratory_technician", "income.laboratory_processing", "remote"],
  ] as const)("finishes the bound %s acquisition/collection/processing at its accepted quote", (room, role, line, kind) => {
    let state = quietClinic(`bound-${room}`);
    wing(state, ["examination", ...(room === "laboratory" ? ["phlebotomy"] : []), room]);
    state = until(hire(state, role), day, candidate => settledAtHome(candidate), `${room} arrival`);
    const accepted = nextService(state, line, room, kind);
    state = until(accepted.state, day, candidate => {
      const work = service(candidate, accepted.id);
      return work.status === "in_service" && work.reservedEmployeeIds.includes(person);
    }, `${room} live work`);
    const original = service(state, accepted.id);
    const posted = advance(unpaidSnapshot(state, [person]));
    expect(isHere(posted), "the accepted live worker survived the unpaid posting").toBe(true);
    expect(member(posted).resignationNotice?.[1]).toBe(2);
    expect(quitEvents(posted)).toHaveLength(0);
    const oneMinute = service(posted, accepted.id);
    expect(oneMinute.quoteFee).toBe(original.quoteFee);
    expect(oneMinute.frozenOperationPhases).toEqual(original.frozenOperationPhases);
    expect(oneMinute.phaseStartedAtFacilityTick).toBe(original.phaseStartedAtFacilityTick);
    const after = until(native(posted), day, candidate => !isHere(candidate), `${room} safe exit`);
    expect(liveReferences(after, person)).toEqual([]);
    const receipts = after.serviceIncomeReceipts.filter(receipt => receipt.actorId === original.actorId && receipt.incomeLineId === line);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.grossAmount).toBe(original.quoteFee);
    expect(quitEvents(after)).toEqual([expect.objectContaining({ definitionId: "alert.staff.quit-insolvency" })]);
  });

  it("completes a purchased training contract before removing the worker, preserving the charged amount", () => {
    let state = optionalStaff("draining-training", ["training"]);
    const before = state.cashCents;
    state = apply(state, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.drain.training" });
    const paidAmount = member(state).training!.paidAmount;
    expect(state.cashCents).toBe(before - Math.round(paidAmount * 100));
    state = until(state, day, candidate => member(candidate).training?.stage === "training", "actual seated training");
    const posting = unpaidSnapshot(state, [person]);
    state = advance(posting);
    expect(isHere(state)).toBe(true);
    expect(member(state).training?.paidAmount).toBe(paidAmount);
    expect(member(state).training?.remainingMinutes).toBe(member(posting).training!.remainingMinutes - 1);
    const returned = until(native(state), day, candidate => !isHere(candidate) || member(candidate).trainingLevel > 1, "training finishes");
    expect(member(returned).trainingLevel).toBe(2);
    expect(member(returned).training?.completedAtFacilityTick).not.toBeNull();
    const exited = until(returned, day, candidate => !isHere(candidate), "trained staff leaves");
    expect(exited.cashCents).toBe(0);
    expect(quitEvents(exited)).toHaveLength(1);
    expect(liveReferences(exited, person)).toEqual([]);
  });

  it("does not clear an unpaid intent with a raise alone and renews paid grace when real funding returns", () => {
    let state = optionalStaff("cash-rescue", ["training"]);
    state = apply(state, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.cash-rescue.training" });
    state = until(state, day, candidate => member(candidate).training?.stage === "training", "funded training underway");
    const pending = advance(unpaidSnapshot(state, [person]));
    expect(isHere(pending)).toBe(true);
    const cutoff = pending.facilityTick;
    const role = roleOf(pending);
    const raised = wage(pending, role.salaryPerExpenseInterval + role.salaryAdjustmentStep);
    expect(member(raised).resignationNotice).toEqual([cutoff, 2]);
    expect(raised.cashCents).toBe(0);
    const funded = apply(raised, { type: "DEV_ADD_MONEY", operationId: "welfare.cash-rescue.funding" });
    const delivered = advance(funded);
    expect(delivered.cashCents).toBeGreaterThan(0);
    expect(member(delivered).resignationNotice?.[1]).toBeUndefined();
    expect(member(delivered).resignationNotice?.[0] ?? 0).toBeGreaterThanOrEqual(funded.facilityTick);
    expect(quitEvents(delivered)).toHaveLength(0);
    expect(member(delivered).training?.paidAmount).toBe(member(pending).training?.paidAmount);
  });

  it("lets the unpaid cause take precedence over an already successful paid intent exactly once", () => {
    let state = optionalStaff("paid-unpaid-collision", ["training"]);
    state = apply(state, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.collision.training" });
    state = until(state, day, candidate => member(candidate).training?.stage === "training", "collision training");
    const poised = paidSnapshot(state, { [person]: quitAt + unpaidLoss });
    member(poised).training!.lastProgressAtFacilityTick = poised.facilityTick;
    poised.campaignSeed = paidSeed([person], 0, 2 * day, true, 2_500);
    const funded = advance(poised);
    expect(member(funded).resignationNotice).toEqual([0, 1]);
    const raw = legacySave(funded, { cashCents: 0, nextPosting: funded.facilityTick + 1 });
    raw.staffWelfareStartedAtTick = (funded as ReturnType<typeof native>).staffWelfareStartedAtTick;
    member(raw).resignationNotice = member(funded).resignationNotice;
    const unpaid = advance(native(raw));
    expect(member(unpaid).resignationNotice).toEqual([unpaid.facilityTick, 2]);
    const exited = until(unpaid, day, candidate => !isHere(candidate), "one safe exit from the competing causes");
    expect(quitEvents(exited)).toEqual([expect.objectContaining({ definitionId: "alert.staff.quit-insolvency" })]);
  });

  it("finishes a last receptionist's accepted check-in and sends a linked chart to the Founder", () => {
    let state = quietClinic("checkin-drain");
    wing(state, ["examination"]);
    state = until(hire(state), day, candidate => settledAtHome(candidate), "front desk arrival");
    const source = Object.values(createInitialGameState(context, { createdAtRealMs: 0 }).encounters)[0]!.frozenCase;
    const id = "synthetic.accepted.checkin";
    state = apply(state, { type: "ADMIT_PATIENT", encounterId: id, caseId: source.id, patientDisplayName: "Synthetic check-in visitor",
      arrivalClass: "routine", operationId: "welfare.checkin.accept" });
    expect(state.encounters[id]!.checkInStatus).not.toBe("checked_in");
    state = advance(unpaidSnapshot(state, [person]));
    expect(isHere(state)).toBe(true);
    const checked = until(native(state), day, candidate => candidate.encounters[id]?.checkInStatus === "checked_in", "real check-in before exit");
    const exited = until(checked, day, candidate => !isHere(candidate), "front desk exit");
    const before = accounting(exited);
    state = apply(exited, { type: "OPEN_CHART", encounterId: id, operationId: "welfare.bound-founder.open" });
    expect(state.environment.founderActivity).toMatchObject({ kind: "attend_encounter", targetId: id });
    expect(accounting(state)).toEqual(before);
    expect(liveReferences(state, person)).toEqual([]);
  });

  it.each(["queued", "performing"] as const)("finishes accepted provider work when the employee leaves from %s care", point => {
    let state = quietClinic(`provider-${point}`, 4);
    wing(state, ["examination", "examination"]);
    state = until(hire(state, "staff.app"), day, candidate => settledAtHome(candidate), "provider arrival");
    const accepted = nextService(state, "income.app_consult", point);
    state = point === "queued" ? accepted.state : until(accepted.state, day, candidate => {
      const work = service(candidate, accepted.id);
      return work.status === "in_service" && work.providerReservation?.kind === "employee" && work.providerReservation.employeeId === person;
    }, "performing provider work");
    const original = service(state, accepted.id);
    const pending = advance(unpaidSnapshot(state, [person], 0));
    expect(isHere(pending)).toBe(true);
    expect(service(pending, accepted.id).quoteFee).toBe(original.quoteFee);
    const exited = until(native(pending), day, candidate => !isHere(candidate), "provider care before exit");
    const finished = service(exited, accepted.id);
    expect(finished.completedAtFacilityTick).not.toBeNull();
    expect(finished.frozenOperationPhases).toEqual(original.frozenOperationPhases);
    expect(exited.serviceIncomeReceipts.filter(receipt => receipt.actorId === original.actorId)).toHaveLength(1);
    expect(liveReferences(exited, person)).toEqual([]);
  });

  it("lets an accepted provider finish while a compatible colleague takes the next newly admitted visit", () => {
    let state = quietClinic("stay-bound-no-new-assignment", 4);
    wing(state, ["examination", "examination"]);
    state = hire(hire(state, "staff.app"), "staff.app", peer);
    state = until(state, day, candidate => settledAtHome(candidate) && settledAtHome(candidate, peer), "both providers arrive");
    const first = nextService(state, "income.app_consult", "bound");
    state = until(first.state, day, candidate => service(candidate, first.id).status === "in_service", "first provider working");
    const binding = service(state, first.id).providerReservation;
    expect(binding?.kind).toBe("employee");
    if (binding?.kind !== "employee") throw new Error("The synthetic first consultation needs an employee provider");
    const departing = binding.employeeId;
    const remaining = departing === person ? peer : person;
    const pending = advance(unpaidSnapshot(state, [departing], 0));
    expect(isHere(pending, departing)).toBe(true);
    expect(service(pending, first.id).providerReservation).toEqual(binding);
    const second = nextService(pending, "income.app_consult", "new");
    const both = until(second.state, day, candidate => service(candidate, second.id).status === "in_service", "spare provider's live work");
    expect(service(both, second.id).providerReservation).toMatchObject({ kind: "employee", employeeId: remaining });
    const exited = until(both, day, candidate => !isHere(candidate, departing), "first provider exits on release");
    expect(service(exited, first.id).completedAtFacilityTick).not.toBeNull();
    expect(liveReferences(exited, departing)).toEqual([]);
  });

  it("honors the frozen outside-read fee and leaves the reading cubicle free without starting a second read", () => {
    let state = quietClinic("outside-read", 5);
    wing(state, ["reading"]);
    state = hire(state, "staff.radiologist");
    state = until(state, day, candidate => Boolean(candidate.outsideRadiologyReads?.some(read => read.employeeId === person)), "actual outside read");
    const job = state.outsideRadiologyReads!.find(read => read.employeeId === person)!;
    const pending = advance(unpaidSnapshot(state, [person], 0));
    expect(isHere(pending)).toBe(true);
    expect(pending.outsideRadiologyReads?.find(read => read.employeeId === person)).toMatchObject({
      sequence: job.sequence, stationId: job.stationId, startedAtFacilityTick: job.startedAtFacilityTick, durationMinutes: job.durationMinutes, fee: job.fee,
    });
    const exited = until(native(pending), day, candidate => !isHere(candidate), "outside read release");
    const receipts = exited.serviceIncomeReceipts.filter(receipt => receipt.actorId === person);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.grossAmount).toBe(job.fee);
    expect(liveReferences(exited, person)).toEqual([]);
    expect(quitEvents(exited)).toHaveLength(1);
  });

  it("keeps an in-house MRI interpretation bound to its reading station until the original result and fee settle", () => {
    let state = quietClinic("center-reading", 4);
    wing(state, ["examination", "mri", "reading"]);
    state = hire(hire(state, tech, "mri-tech"), "staff.radiologist");
    state = until(state, day, candidate => settledAtHome(candidate) && settledAtHome(candidate, "mri-tech"), "MRI and reading posts ready");
    const scan = nextService(state, "income.mri", "center-read");
    const activeRead = (candidate: GameState) => candidate.serviceOperations.find(operation => operation.status === "in_service" &&
      operation.diagnosticPhaseWork?.kind === "interpretation" && operation.reservedEmployeeIds.includes(person));
    state = until(scan.state, day, candidate => Boolean(activeRead(candidate)), "actual in-house reading");
    const read = activeRead(state)!;
    const { orderId, phaseId, readIncomeFee } = read.diagnosticPhaseWork!;
    expect(readIncomeFee ?? 0).toBeGreaterThan(0);
    const key = `income.diagnostic-read.${orderId}.${phaseId}`;
    const expected = [expect.objectContaining({ transactionKey: key, actorId: person, grossAmount: readIncomeFee, netCashDelta: readIncomeFee })];
    const matched = until(state, day, candidate => service(candidate, scan.id).completedAtFacilityTick !== null, "same MRI read with no resignation");
    const outsideHistory = state.serviceIncomeReceipts.filter(receipt => receipt.actorId === person);
    const matchedDelta = receiptDelta(state, matched, receipt => receipt.transactionKey === key);
    expect(outsideHistory.length).toBeGreaterThan(0);
    expect(matchedDelta).toEqual(expected);
    console.info("welfare MRI ledger control", JSON.stringify({ openingTick: state.facilityTick, openingReadReceipts: outsideHistory.length,
      finishedTick: matched.facilityTick, transactionKey: key, matchedAmount: matchedDelta[0]!.grossAmount }));
    const before = unpaidSnapshot(state, [person], 0);
    const pending = advance(before);
    expect(isHere(pending)).toBe(true);
    expect(activeRead(pending)?.diagnosticPhaseWork?.resource).toEqual(read.diagnosticPhaseWork!.resource);
    expect(activeRead(pending)?.diagnosticPhaseWork?.remainingMinutes ?? Infinity).toBeLessThan(read.diagnosticPhaseWork!.remainingMinutes);
    const exited = until(native(pending), day, candidate => !isHere(candidate) && service(candidate, scan.id).completedAtFacilityTick !== null, "read and visit both finish");
    expect(receiptDelta(before, exited, receipt => receipt.transactionKey === key)).toEqual(expected);
    expect(receiptDelta(before, exited, receipt => receipt.actorId === person && receipt.transactionKey !== key)).toEqual([]);
    expect(service(exited, read.id).completedAtFacilityTick).not.toBeNull();
    expect(liveReferences(exited, person)).toEqual([]);
  });

  it("drains exactly one accepted GLP slot at its quoted payment without perpetuating unpaid work", () => {
    let state = quietClinic("glp-slot");
    wing(state, ["glp1_telehealth_suite"]);
    state = until(hire(state, "staff.glp1_np"), day, candidate => candidate.environment.glp1AutomationSlots.some(slot => slot.employeeId === person), "accepted GLP slot");
    const slot = state.environment.glp1AutomationSlots.find(slot => slot.employeeId === person)!;
    const pending = advance(unpaidSnapshot(state, [person], 0));
    expect(isHere(pending)).toBe(true);
    expect(pending.environment.glp1AutomationSlots).toContainEqual(slot);
    const exited = until(native(pending), day, candidate => !isHere(candidate), "GLP consultation release");
    expect(exited.facilityTick).toBeGreaterThanOrEqual(slot.nextPayoutTick);
    expect(exited.environment.glp1AutomationConsultationsCompleted).toBe(state.environment.glp1AutomationConsultationsCompleted + 1);
    expect(exited.serviceIncomeReceipts.filter(receipt => receipt.incomeLineId === "income.glp1_telehealth")).toEqual([
      expect.objectContaining({ grossAmount: slot.quotePayment ?? context.balanceRelease.environment.glp1AutomationPayment }),
    ]);
    expect(liveReferences(exited, person)).toEqual([]);
  });

  it("finishes a current executive round and drops its live terms when the Executive actually exits", () => {
    let state = quietClinic("management-drain", 5);
    wing(state, ["executive_office"]);
    state = until(hire(state, "staff.executive"), day, candidate => candidate.levelFive?.management.round?.status === "working", "executive seated work");
    const round = state.levelFive!.management.round!;
    const pending = advance(unpaidSnapshot(state, [person], 0));
    expect(isHere(pending)).toBe(true);
    expect(pending.levelFive?.management.round).toMatchObject({ id: round.id, effects: round.effects, remainingWorkMinutes: round.remainingWorkMinutes - 1 });
    const exited = until(native(pending), day, candidate => !isHere(candidate), "completed management contract");
    expect(exited.levelFive?.management.round).toMatchObject({ id: round.id, status: "completed", effects: round.effects, remainingWorkMinutes: 0 });
    expect(exited.levelFive?.management.activeTerms ?? null).toBeNull();
    expect(liveReferences(exited, person)).toEqual([]);
  });

  it("releases a retail checkout/actor trip without charging twice or leaving an employee actor live", () => {
    let state = optionalStaff("retail-exit", ["coffee_kiosk"]);
    state = apply(state, { type: "START_RETAIL_PURCHASE", incomeLineId: "income.coffee", actorKind: "employee", actorId: person,
      operationId: "welfare.retail.checkout" });
    state = until(state, day, candidate => candidate.retailOperations.some(operation => operation.actorId === person && operation.status === "purchasing"), "retail checkout in progress");
    const trip = state.retailOperations.find(operation => operation.actorId === person)!;
    const before = unpaidSnapshot(state, [person]);
    const exited = until(advance(before), day, candidate => !isHere(candidate), "shopper exit");
    expect(liveReferences(exited, person)).toEqual([]);
    const receipts = exited.serviceIncomeReceipts.filter(receipt => receipt.actorId === trip.actorId && receipt.incomeLineId === trip.incomeLineId);
    expect(receipts.length).toBeLessThanOrEqual(1);
    expect(quitEvents(exited)).toHaveLength(1);
    expect(accounting(exited).cards).toBe(accounting(before).cards);
  });

  it("finishes an already accepted checkout with a departing serving worker at the frozen price and stock cost", () => {
    let state = quietClinic("retail-server");
    wing(state, ["pharmacy"]);
    state = until(hire(state, "staff.pharmacist"), day, candidate => settledAtHome(candidate), "pharmacy post staffed");
    const customer = "synthetic.retail.customer";
    const orderId = "welfare.pharmacy.order";
    const incomeLineId = "income.pharmacy_pickup";
    state = apply(state, { type: "AUTHORIZE_RETAIL_ORDER", orderId, actorId: customer, actorKind: "retail_visitor", incomeLineId, operationId: "welfare.pharmacy.authorize" });
    state = apply(state, { type: "START_RETAIL_PURCHASE", actorId: customer, actorKind: "retail_visitor", incomeLineId,
      authorizedOrderId: orderId, operationId: "welfare.pharmacy.start" });
    const serving = (state: GameState) => state.retailOperations.find(row => row.servingEmployeeId === person && row.status === "purchasing");
    state = until(state, day, candidate => Boolean(serving(candidate)), "server doing accepted checkout");
    const trip = serving(state)!;
    const opening = unpaidSnapshot(state, [person], 0);
    const pending = advance(opening);
    expect(isHere(pending)).toBe(true);
    expect(serving(pending)?.quoteStockCost).toBe(trip.quoteStockCost);
    const exited = until(pending, day, candidate => !isHere(candidate), "checkout released the server");
    expect(receiptDelta(opening, exited, receipt => receipt.transactionKey === `income.retail.${trip.id}.${incomeLineId}`)).toEqual([
      expect.objectContaining({ grossAmount: trip.quoteGross, stockCost: trip.quoteStockCost, netCashDelta: trip.quoteGross - trip.quoteStockCost }),
    ]);
    expect(liveReferences(exited, person)).toEqual([]);
  });

  it("releases an actual Founder praise target when its employee departs before the action settles", () => {
    const clinic = optionalStaff("praise-exit");
    const owed = unpaidSnapshot(clinic, [person], 0);
    const praising = apply(owed, { type: "PRAISE_EMPLOYEE", employeeId: person, operationId: "welfare.departure.praise" });
    expect(praising.environment.founderActivity).toMatchObject({ kind: "praise_employee", targetId: person });
    const exited = until(advance(praising), day, state => !isHere(state), "praise target safely released");
    expect(liveReferences(exited, person)).toEqual([]);
    expect(quitEvents(exited)).toHaveLength(1);
  });

  it("resolves the live Founder/employee discussion link before removing the staff identity", () => {
    let state = quietClinic("live-discussion");
    wing(state, ["reading"]);
    state = until(hire(state, "staff.radiologist"), day, candidate => settledAtHome(candidate), "discussion worker at reading post");
    const legacy = legacySave(state);
    legacy.nextEmployeeDiscussionTick = state.facilityTick + 1;
    state = until(legacy, day, candidate => Object.values(getEmployeeDiscussions(candidate)).some(row => row.employeeId === person), "real discussion invitation");
    const initial = Object.values(getEmployeeDiscussions(state)).find(row => row.employeeId === person)!;
    state = apply(state, { type: "OPEN_EMPLOYEE_DISCUSSION", discussionId: initial.id, operationId: "welfare.discussion.open" });
    expect(state.openEmployeeDiscussionId).toBe(initial.id);
    const posting = unpaidSnapshot(state, [person]);
    state = advance(posting);
    if (isHere(state) && state.openEmployeeDiscussionId === initial.id) {
      state = apply(state, { type: "CLOSE_EMPLOYEE_DISCUSSION", discussionId: initial.id, operationId: "welfare.discussion.close" });
    }
    const exited = until(state, day, candidate => !isHere(candidate), "safe discussion release");
    expect(liveReferences(exited, person)).toEqual([]);
    expect(exited.openEmployeeDiscussionId ?? null).toBeNull();
    expect(exited.environment.pendingFounderConsult?.targetId).not.toBe(initial.id);
    expect(exited.environment.founderActivity?.targetId).not.toBe(initial.id);
    expect(accounting(exited).cards).toBe(accounting(posting).cards);
  });

  it.each([
    ["staged_result_component", "case.mondor-disease.evaluation-and-management", "ultrasound", tech],
    ["continuation", "case.fhh.evaluation-to-confirmed-management", "laboratory", "staff.laboratory_technician"],
    ["terminal", "case.fhh.suggestive-results-confirmation", "laboratory", "staff.laboratory_technician"],
  ] as const)("keeps the accepted %s diagnostic order, work witness and billing through a bound-worker exit", (purpose, caseId, room, role) => {
    let state = quietClinic(`diagnostic-${purpose}`);
    wing(state, ["examination", "ultrasound", "reading", "phlebotomy", "laboratory"]);
    state = hire(hire(hire(hire(state, tech, "scan"), "staff.radiologist", "read"), "staff.phlebotomist", "collect"), "staff.laboratory_technician", "lab");
    const employee = state.employees.find(row => row.staffRoleDefinitionId === role)!;
    const id = `synthetic.diagnostic.${purpose}`;
    state = apply(state, { type: "ADMIT_PATIENT", encounterId: id, caseId, patientDisplayName: "Synthetic diagnostic visitor",
      arrivalClass: "routine", operationId: `welfare.diagnostic.admit.${purpose}` });
    state = until(state, day, candidate => candidate.encounters[id]?.checkInStatus === "checked_in", "diagnostic check-in");
    state = apply(state, { type: "OPEN_CHART", encounterId: id, operationId: `welfare.diagnostic.open.${purpose}` });
    state = until(state, day, candidate => getCurrentQuestion(candidate, id) !== null, "diagnostic chart ready");
    const encounter = state.encounters[id]!;
    const node = encounter.frozenCase.decisionNodes[encounter.currentNodeIndex]!;
    state = apply(state, { type: "SUBMIT_ANSWER", encounterId: id, decisionNodeId: node.id,
      answerChoiceId: node.answerChoices.find(choice => choice.isCorrect)!.id, reviewedAtMs: state.createdAtRealMs + state.facilityTick * 1000,
      operationId: `welfare.diagnostic.answer.${purpose}` });
    if (state.encounters[id]!.steps[encounter.currentNodeIndex]?.status === "feedback_pending") {
      state = apply(state, { type: "ACKNOWLEDGE_DECISION_FEEDBACK", encounterId: id, decisionNodeId: node.id,
        operationId: `welfare.diagnostic.proceed.${purpose}` });
    }
    const accepted = getDiagnosticOrderPlans(state).find(order => order.encounterId === id)!;
    expect(accepted?.execution).toBe("supported");
    const contract = (state: GameState) => getDiagnosticOrderPlans(state).find(order => order.orderId === accepted.orderId)!;
    state = until(state, day, candidate => candidate.serviceOperations.some(operation => operation.status === "in_service" &&
      operation.reservedEmployeeIds.includes(employee.id) && (operation.diagnosticPhysicalWork || operation.diagnosticPhaseWork)), `${room} actually working`);
    expect(state.serviceOperations.some(operation => operation.actorId === id && operation.testChoiceOrder?.purpose === purpose)).toBe(true);
    const active = state.serviceOperations.find(operation => operation.status === "in_service" && operation.reservedEmployeeIds.includes(employee.id))!;
    const progress = (candidate: GameState) => service(candidate, active.id).diagnosticPhaseWork?.remainingMinutes ??
      service(candidate, active.id).diagnosticPhysicalWork?.remainingPhaseMinutes;
    const before = unpaidSnapshot(state, [employee.id], 0);
    const phaseId = active.diagnosticPhaseWork?.phaseId ?? active.diagnosticPhysicalWork?.phaseBindings.find(binding =>
      binding.operationPhaseId === active.frozenOperationPhases![active.phaseIndex]!.id)?.diagnosticPhaseId;
    const completedPhase = (state: GameState) => contract(state).phases.find(phase => phase.id === phaseId);
    expect(phaseId, "the bound physical phase belongs to this diagnostic order").toBeDefined();
    const completed = (candidate: GameState) => contract(candidate).careComplete.reachedAtTick != null &&
      completedPhase(candidate)?.status === "completed";
    const steady = until(state, 2 * day, completed, "matched diagnostic phase and care completion");
    expect(completedPhase(steady)).toMatchObject({ serviceOperationId: active.id, status: "completed", remainingMinutes: 0 });
    const pending = advance(before);
    expect(isHere(pending, employee.id)).toBe(true);
    expect(service(pending, active.id).frozenOperationPhases).toEqual(active.frozenOperationPhases);
    expect(progress(pending) ?? Infinity).toBeLessThan(progress(before) ?? 0);
    const done = until(native(pending), 2 * day, candidate => !isHere(candidate, employee.id) && completed(candidate), "diagnostic work and safe removal");
    expect(contract(done).sources).toEqual(accepted.sources);
    expect(completedPhase(done)).toMatchObject({ serviceOperationId: active.id, status: "completed", remainingMinutes: 0 });
    expect(completedPhase(done)!.completedAtTick).not.toBeNull();
    expect(liveReferences(done, employee.id)).toEqual([]);
    const ledger = done.serviceIncomeReceipts.map(receipt => receipt.transactionKey);
    expect(new Set(ledger).size).toBe(ledger.length);
    expect(orderCharges(before, done, contract(done))).toEqual(orderCharges(state, steady, contract(steady)));
    expect(accounting(done).cards).toBe(accounting(before).cards);
  });

  it("keeps the B-013 shared-point fixture valid through blocked younger-first care and real release", () => {
    const fixture = sharedSpaceFixture({ retained: true, midWalk: true, postOp: true });
    occupySharedBedside(fixture);
    let state: GameState = native(fixture.state);
    const monitor = careProgress(fixture, state);
    for (let i = 0; i < fixture.bound && !monitor.witness().olderAfterClear; i++) {
      const next = advance(state);
      monitor.observe(state, next);
      state = next;
    }
    const witness = monitor.witness();
    expect(witness.youngerWhileBlocked).toBe(true);
    expect(witness.olderAfterClear).toBe(true);
    expect(witness.clearBeds[0]!).toBeLessThanOrEqual(witness.clearBeds[1]!);
    console.info("welfare B-013 geometry control", JSON.stringify({ ...witness, frozenBound: fixture.bound }));
  });

  it.each([false, true])("reuses B-013 blocked older/clear younger beds across a native mid-walk departure (all nurses unpaid: %s)", allUnpaid => {
    const fixture = sharedSpaceFixture({ retained: true, midWalk: true, postOp: allUnpaid });
    const initial = fixture.state;
    if (allUnpaid) {
      // Release 47 contains the separately approved 4/3 caps. Extend the
      // existing connected geometry without moving either occupied room.
      wing(initial, ["periop_recovery", "periop_recovery", "staff_break", "staff_break", "staff_break"], { x: 3, y: 10, spineX: 26 });
      expect(initial.rooms.filter(room => room.roomDefinitionId === "room.periop_recovery")).toHaveLength(4);
      expect(initial.rooms.filter(room => room.roomDefinitionId === "room.staff_break")).toHaveLength(3);
    }
    const parent = initial.retailExternalActors.find(actor => actor.id === fixture.blockerId)!;
    expect(parent.pathIndex).toBeGreaterThan(0);
    expect(parent.pathIndex).toBeLessThan(parent.path.length - 1);
    expect(samePoint(parent.path.at(-1), fixture.blockedPoint)).toBe(true);
    expect(service(initial, fixture.patientIds[2]!).periopBedReservation?.roomInstanceId).toBe(PERIOP_ROOMS[1]);
    const nurses = initial.employees.filter(employee => employee.staffRoleDefinitionId === nurseRole);
    expect(nurses.length).toBeGreaterThan(1);
    const incumbent = occupySharedBedside(fixture);
    const affected = allUnpaid ? nurses.map(employee => employee.id) : [incumbent];
    const posting = unpaidSnapshot(initial, affected);
    const monitor = careProgress(fixture, posting);
    let state: GameState = advance(posting);
    expect(affected.some(id => state.employees.some(employee => employee.id === id && member(state, id).resignationNotice?.[1] === 2)),
      "retain a nurse to finish the in-progress bedside or accepted cohort").toBe(true);
    monitor.observe(posting, state);
    if (allUnpaid) {
      const blocked = gameReducer(state, { type: "START_SERVICE_OPERATION", incomeLineId: "income.endoscopy", actorKind: "visitor", operationId: "welfare.drain.closed" }, context);
      expect(blocked.operationReceipts["welfare.drain.closed"]?.status).toBe("rejected");
      expect(blocked.serviceOperations.map(operation => operation.id)).toEqual(fixture.patientIds);
    }
    const frozen = new Map(initial.serviceOperations.map(operation => [operation.id, [operation.frozenOperationPhases, operation.quoteFee]]));
    state = native(state);
    const cutoff = posting.facilityTick + 1;
    for (let i = 1; i < fixture.bound && !(fixture.initialTasks.every(row => bedside(state, row).remainingMinutes === 0) && monitor.procedures); i++) {
      const next = advance(state);
      monitor.observe(state, next);
      state = next;
      for (const employee of state.employees.filter(employee => affected.includes(employee.id))) {
        expect(member(state, employee.id).resignationNotice).toEqual([cutoff, 2]);
      }
    }
    const witness = monitor.witness();
    expect(witness.youngerWhileBlocked).toBe(true);
    expect(witness.olderAfterClear).toBe(true);
    expect(witness.clearBeds[0]!).toBeLessThanOrEqual(witness.clearBeds[1]!);
    expect(monitor.procedures).toBeGreaterThan(0);
    for (const task of fixture.initialTasks) {
      expect(monitor.work.get(task.id)).toBe(task.remaining);
      expect(service(state, task.id).periopNurseAttention?.tasks.find(row => row.phaseIndex === task.phaseIndex)?.remainingMinutes).toBe(0);
      expect([service(state, task.id).frozenOperationPhases, service(state, task.id).quoteFee]).toEqual(frozen.get(task.id));
    }
    const completionBound = fixture.bound + initial.serviceOperations.flatMap(operation => operation.frozenOperationPhases ?? [])
      .reduce((minutes, phase) => minutes + phase.durationMinutes, 0);
    state = until(state, completionBound, candidate => affected.every(id => !isHere(candidate, id)) && fixture.patientIds.every(id => !live(service(candidate, id))), "real nursing and safe exits");
    expect(quitEvents(state)).toHaveLength(affected.length);
    for (const id of affected) expect(liveReferences(state, id)).toEqual([]);
    for (const id of fixture.patientIds) {
      const operation = service(state, id);
      expect(operation.completedAtFacilityTick).not.toBeNull();
      expect(state.serviceIncomeReceipts.filter(receipt => receipt.actorId === operation.actorId && receipt.incomeLineId === operation.incomeLineId)).toHaveLength(1);
    }
    if (allUnpaid) {
      const replace = "synthetic.replacement.nurse";
      const hiringCost = context.balanceRelease.facility.staffRoleDefinitions.find(role => role.id === nurseRole)!.hiringCost;
      const grants = Math.max(0, Math.ceil((hiringCost - state.cashCents / 100) / context.balanceRelease.development.addMoneyAmount));
      for (let grant = 0; grant < grants; grant++) state = apply(state, { type: "DEV_ADD_MONEY", operationId: `welfare.replacement-funding.${grant}` });
      state = hire(state, nurseRole, replace);
      state = until(state, day, candidate => settledAtHome(candidate, replace), "replacement nurse arrives");
      const reopened = nextService(state, "income.endoscopy", "after-replacement");
      const completed = until(reopened.state, completionBound, candidate => service(candidate, reopened.id).completedAtFacilityTick !== null, "replacement care");
      const attention = service(completed, reopened.id).periopNurseAttention!.tasks;
      expect(attention.length).toBeGreaterThan(0);
      for (const task of attention) {
        expect(task.remainingMinutes).toBe(0);
        expect(task.startedAtFacilityTick).not.toBeNull();
        expect(task.completedAtFacilityTick).not.toBeNull();
      }
      expect(state.serviceOperations.filter(operation => fixture.patientIds.includes(operation.id)).length).toBe(fixture.patientIds.length);
    }
  });
});
