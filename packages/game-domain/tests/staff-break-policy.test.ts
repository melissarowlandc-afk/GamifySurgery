import { describe, expect, it } from "vitest";
import {
  advanceEmployeeMovement, advanceLevelThreeSupport, createInitialGameState,
  deserializeGameState, gameReducer, getBestOperationalStaffRoomMoraleBonus,
  getEmployeeEffectiveMorale, getFounderOfficeMoraleBonus, serializeGameState,
  getRoomDefinition, getRoomNavigationAnchor,
  type GameState, type ServiceOperationState,
} from "../src";
import { createBreakBenefitClinic } from "../../../tests/fixtures/break-room-benefit";
import { createLevelFiveStateQaContext } from "../../../tests/fixtures/level-five-state";
import { breakOpportunity, day, legacySave } from "./staff-welfare.fixture";

const context = createLevelFiveStateQaContext();
const tuning = context.balanceRelease.environment.levelThreeSupport;
type Kind = "break" | "gym";

function fixture(kind: Kind = "break", level: 3 | 4 | 5 = kind === "gym" ? 5 : 3, role?: string) {
  const state = createBreakBenefitClinic(level, kind === "gym" ? "gym" : "break", context, "staff-break-regression");
  const chosen = state.employees.find(employee => employee.staffRoleDefinitionId === (role ?? (level === 3 ? "staff.or_nurse" : "staff.receptionist")))!;
  state.employees = [chosen];
  chosen.location = { ...chosen.path.at(-1)! }; chosen.pathIndex = chosen.path.length - 1;
  chosen.morale = 75; chosen.lastBreakAtFacilityTick = null; chosen.facilityTask = null;
  chosen.nextIdleActionAtFacilityTick = Number.MAX_SAFE_INTEGER;
  state.serviceAppointmentsEnabled = false;
  state.nextRoutineArrivalTick = state.nextFinancialPostingTick = state.nextEmployeeDiscussionTick = state.nextExternalRetailOpportunityTick = Number.MAX_SAFE_INTEGER;
  state.environment.nextLitterSpawnTick = state.environment.nextWaterCoolerDrainTick = state.environment.nextAmbientPedestrianTick = Number.MAX_SAFE_INTEGER;
  state.environment.founderActivity = null;
  state.retailNextOpportunityTicks[`employee:${chosen.id}`] = Number.MAX_SAFE_INTEGER;
  const coffee = new Set(state.rooms.filter(room => room.roomDefinitionId === "room.coffee_kiosk").map(room => room.id));
  state.rooms = state.rooms.filter(room => !coffee.has(room.id)); state.doors = state.doors.filter(door => !coffee.has(door.roomId));
  return state;
}

function support(state: GameState, count = 1) {
  for (let i = 0; i < count; i++) {
    state.facilityTick++; advanceLevelThreeSupport(state, context); advanceEmployeeMovement(state, context);
  }
}
function tick(state: GameState) {
  return gameReducer(state, { type: "ADVANCE_TICK", operationId: `staff.break.tick.${state.facilityTick}`, advancedAtRealMs: state.createdAtRealMs + (state.facilityTick + 1) * 1000 }, context);
}

// Morale/pay design 188–190: pick a real eligible draw close to the fixture's
// opening minute. A draw below 25% selects at every morale tier, even at 100.
function openingWithOffer(state: GameState, followingShift = false) {
  const shift = Math.floor(state.facilityTick / day);
  const employeeId = state.employees[0]!.id;
  for (let index = 0; index < 10_000; index++) {
    const seed = `standing-break.${index}`;
    const offset = breakOpportunity(seed, employeeId, shift, 2_500);
    if (offset === undefined) continue;
    const due = shift * day + offset;
    if (due <= state.facilityTick || due > state.facilityTick + tuning.breakDurationMinutes) continue;
    const next = breakOpportunity(seed, employeeId, shift + 1, 2_500);
    if (followingShift && (next === undefined || next > day / 2)) continue;
    return { opening: { ...state, campaignSeed: seed }, due, nextDue: (shift + 1) * day + (next ?? 0) };
  }
  throw new Error("No seeded eligible break in the fixture's opening window");
}

function through(state: GameState, end: number, stop = (_: GameState) => false): GameState {
  while (state.facilityTick < end && !stop(state)) state = tick(state);
  return state;
}

const takingBreak = (state: GameState) => state.employees[0]!.facilityTask?.kind === "take_break";

function acceptBreak(state: GameState): GameState {
  const { opening, due } = openingWithOffer(state);
  const accepted = through(opening, due + 1, takingBreak);
  expect(takingBreak(accepted), "scheduled break has a real task").toBe(true);
  return accepted;
}

// Morale/pay design 188–190 lets the retained timestamp represent either
// the attempt or its interruption. Neither grants seated-work credit.
function expectInterruptedAt(last: number | null | undefined, started: number, interrupted: number) {
  expect(last).toBeGreaterThanOrEqual(started);
  expect(last).toBeLessThanOrEqual(interrupted);
}

function care(state: GameState, nextPhase = false) {
  const employee = state.employees[0]!;
  const phase = { id: "needed-care", roomDefinitionId: "room.ambulatory_or", durationMinutes: 120, staffRoleDefinitionIds: [employee.staffRoleDefinitionId] };
  const operation: ServiceOperationState = {
    id: "staff.break.care", incomeLineId: "income.ambulatory_operation", catalogVersion: 1,
    actorKind: "visitor", actorId: "staff.break.care", displayName: "Queued care", appearance: null,
    status: nextPhase ? "waiting_for_next_phase" : "waiting_for_resources", createdAtFacilityTick: state.facilityTick,
    waitDeadlineFacilityTick: Number.MAX_SAFE_INTEGER, startedAtFacilityTick: null, completedAtFacilityTick: null, cancelledAtFacilityTick: null,
    quoteFee: 1300, phaseIndex: 0, phaseStartedAtFacilityTick: null, phaseEndsAtFacilityTick: null,
    reservedRoomInstanceIds: [], reservedEmployeeIds: [], providerReservation: null,
    location: { x: 32, y: 22 }, path: [{ x: 32, y: 22 }], pathIndex: 0,
    lastMovedAtFacilityTick: state.facilityTick, cancellationReason: null,
    frozenOperationPhases: nextPhase ? [{ ...phase, id: "previous", staffRoleDefinitionIds: [] }, phase] : [phase],
  };
  state.serviceOperations.push(operation);
}

describe("staff Break Room and gym policy", () => {
  it.each(["break", "gym"] as const)("offers seeded short %s visits across all morale tiers, including 100", kind => {
    for (const effective of [79, 80, 89, 90, 99, 100]) {
      const source = fixture(kind);
      const state = legacySave(source, { moods: { [source.employees[0]!.id]: effective - getFounderOfficeMoraleBonus(source) } });
      const employee = state.employees[0]!;
      expect(getEmployeeEffectiveMorale(state, employee)).toBe(effective);
      const { opening, due } = openingWithOffer(state);
      const offered = through(opening, due + 1, takingBreak);
      // Morale/pay design 184, 188–189: 100 morale is eligible for an actual visit.
      expect.soft(offered.employees[0]!.facilityTask, `selected draw at ${effective}% morale`).toMatchObject({ kind: "take_break", workMinutesRemaining: 15,
        roomUpgradeBreakBenefit: { baselineMoraleGain: 5, moraleGain: 5 } });
    }
    const source = fixture(kind), shift = Math.floor(source.facilityTick / day), id = source.employees[0]!.id;
    const missedSeed = Array.from({ length: 20 }, (_, index) => `standing-break-miss.${index}`)
      .find(seed => breakOpportunity(seed, id, shift, 6_500) === undefined)!;
    expect(missedSeed).toBeDefined();
    const missed = legacySave(source, { moods: { [id]: 89 - getFounderOfficeMoraleBonus(source) } });
    // Morale/pay design 188–190: a missed eligible draw means no visit this shift.
    expect(takingBreak(through({ ...missed, campaignSeed: missedSeed }, (shift + 1) * day - 1, takingBreak))).toBe(false);
  });

  it.each(["break", "gym"] as const)("uses 480 minutes below 90 and 960 at 90-99 for %s, based on effective morale", kind => {
    for (const [effective, cooldown] of [[89, 480], [90, 960], [99, 960]] as const) {
      const source = fixture(kind), id = source.employees[0]!.id;
      const { opening, due } = openingWithOffer(legacySave(source, {
        tick: 3 * day + 100, moods: { [id]: effective - getFounderOfficeMoraleBonus(source) },
      }));
      // Morale/pay design 184, 188–190: compare the same offer at either side
      // of the cooldown. Expiry alone is no longer an assignment trigger.
      const cooling = legacySave(opening), eligible = legacySave(opening);
      cooling.employees[0]!.lastBreakAtFacilityTick = due - cooldown + 1;
      eligible.employees[0]!.lastBreakAtFacilityTick = due - cooldown;
      expect(through(cooling, due).employees[0]!.facilityTask).toBeNull();
      expect(through(eligible, due + 1, takingBreak).employees[0]!.facilityTask?.kind).toBe("take_break");
    }
  });

  it("re-evaluates the cooldown tier when effective morale crosses 90", () => {
    const source = fixture("gym"), employee = source.employees[0]!;
    const { opening, due } = openingWithOffer(legacySave(source, {
      tick: 2 * day + 100, moods: { [employee.id]: 90 - getFounderOfficeMoraleBonus(source) },
    }));
    const historical = legacySave(opening);
    historical.employees[0]!.lastBreakAtFacilityTick = due - tuning.breakCooldownMinutes;
    // Morale/pay design 184, 188–190: offer to the same worker after a real
    // morale-loss command moves them below the doubled cooldown threshold.
    const role = context.balanceRelease.facility.staffRoleDefinitions.find(candidate => candidate.id === employee.staffRoleDefinitionId)!;
    const lowered = gameReducer(historical, { type: "SET_EMPLOYEE_SALARY", operationId: "staff.break.cross-90",
      employeeId: employee.id, salaryPerExpenseInterval: employee.salaryPerExpenseInterval - role.salaryAdjustmentStep }, context);
    expect(lowered.operationReceipts["staff.break.cross-90"]?.status).toBe("applied");
    expect(getEmployeeEffectiveMorale(lowered, lowered.employees[0]!)).toBeLessThan(90);
    expect(through(historical, due).employees[0]!.facilityTask).toBeNull();
    expect(through(lowered, due + 1, takingBreak).employees[0]!.facilityTask?.kind).toBe("take_break");
  });

  it.each(["break", "gym"] as const)("earns one full %s award and shares the 480-minute cooldown", kind => {
    const { opening, due, nextDue } = openingWithOffer(legacySave(fixture(kind)), true);
    let state = through(opening, due + 1, takingBreak);
    expect(takingBreak(state)).toBe(true);
    const employee = state.employees[0]!;
    for (let i = 0; i < 150 && employee.facilityTask; i++) support(state);
    expect(employee.morale).toBe(80);
    const completedAt = employee.lastBreakAtFacilityTick!;
    state = through(state, completedAt + 479);
    expect(state.employees[0]!.facilityTask).toBeNull();
    // Morale/pay design 189: an earned visit consumes this shift's attempt,
    // even when the shared cooldown expires before the next shift.
    state = through(state, (Math.floor(completedAt / day) + 1) * day - 1, takingBreak);
    expect(takingBreak(state), "no second completed-shift attempt after cooldown expiry").toBe(false);
    state = through(state, nextDue + 1, takingBreak);
    expect(state.employees[0]!.facilityTask?.kind).toBe("take_break");
  });

  it.each([
    ["break", "outbound", false], ["break", "seated", true],
    ["gym", "outbound", true], ["gym", "seated", false],
  ] as const)("interrupts %s %s for care, frees the seat and throttles retries", (kind, stage, nextPhase) => {
    const { opening, due, nextDue } = openingWithOffer(legacySave(fixture(kind)), true);
    let state = through(opening, due + 1, takingBreak);
    const employee = state.employees[0]!;
    if (stage === "seated") for (let i = 0; i < 100 && employee.pathIndex < employee.path.length - 1; i++) support(state);
    expect(employee.facilityTask?.kind).toBe("take_break");
    const started = employee.facilityTask!.startedAtFacilityTick;
    const morale = employee.morale;
    care(state, nextPhase); support(state);
    expect(employee.facilityTask).toBeNull(); expect(employee.morale).toBe(morale);
    expectInterruptedAt(employee.lastBreakAtFacilityTick, started, state.facilityTick);
    expect(state.employees.filter(row => row.facilityTask?.kind === "take_break")).toHaveLength(0);
    const interruptedAt = state.facilityTick;
    state.serviceOperations = [];
    state = through(state, interruptedAt + 479);
    expect(state.employees[0]!.facilityTask).toBeNull();
    // Morale/pay design 188–190: preemption frees the seat and consumes the
    // attempt without credit. The next shift can offer a fresh visit.
    state = through(state, (Math.floor(interruptedAt / day) + 1) * day - 1, takingBreak);
    expect(takingBreak(state), "no same-shift retry after a preempted attempt").toBe(false);
    state = through(state, nextDue + 1, takingBreak);
    expect(state.employees[0]!.facilityTask?.kind).toBe("take_break");
  });

  it("interrupts a receptionist's gym trip for check-in without partial credit", () => {
    const state = acceptBreak(legacySave(fixture("gym"))), employee = state.employees[0]!;
    const started = employee.facilityTask!.startedAtFacilityTick;
    const encounter = structuredClone(Object.values(createInitialGameState(context).encounters)[0]!);
    encounter.checkInStatus = "awaiting_staff"; encounter.patientMovement = null;
    state.encounters[encounter.id] = encounter;
    support(state);
    expect(employee.facilityTask).toBeNull(); expect(employee.morale).toBe(75);
    expectInterruptedAt(employee.lastBreakAtFacilityTick, started, state.facilityTick);
    const home = state.rooms.find(room => room.id === employee.homeRoomInstanceId)!;
    expect(employee.path.at(-1)).toEqual(getRoomNavigationAnchor(home, getRoomDefinition(home.roomDefinitionId, context)!, "staff"));
  });

  it("lets a receptionist rest after check-in while the patient waits for a clinician", () => {
    const opening = legacySave(fixture("gym"));
    const encounter = structuredClone(Object.values(createInitialGameState(context).encounters)[0]!);
    encounter.checkInStatus = "checked_in"; encounter.patientMovement = null; encounter.lifecycle = "waiting_unopened";
    opening.encounters[encounter.id] = encounter;
    const state = acceptBreak(opening), employee = state.employees[0]!;
    expect(employee.facilityTask?.kind).toBe("take_break");
    expect(employee.morale).toBe(75);
  });

  it("preempts a break for a concrete legacy pending-result staff reservation", () => {
    const state = acceptBreak(legacySave(fixture("break", 4, "staff.imaging_technician"))), employee = state.employees[0]!;
    expect(employee.facilityTask?.kind).toBe("take_break");
    const started = employee.facilityTask!.startedAtFacilityTick;
    const encounter = structuredClone(Object.values(createInitialGameState(context).encounters)[0]!);
    encounter.checkInStatus = "checked_in"; encounter.patientMovement = null;
    encounter.pendingResult = {
      operationId: "break.legacy.resource", gateId: "legacy.gate", originatingNodeIndex: 0,
      resultTypeId: "test.legacy.imaging", pendingLabel: "Pending imaging", resultNarrative: "Ready",
      routeId: "test.legacy.imaging", routeDisplayName: "Legacy imaging", scheduledAtTick: state.facilityTick,
      serviceDurationTicks: 60, durationTicks: 60, dueTick: state.facilityTick + 60, deliveredAtTick: null,
      offsiteReturnStartedAtTick: null, offsiteTravel: null, patientTravel: null, patientRemainsOnsite: true,
      timingPhases: [], resourceReservations: [], imagingTechnicianId: employee.id,
    };
    state.encounters[encounter.id] = encounter;
    support(state);
    expect(employee.facilityTask).toBeNull(); expect(employee.morale).toBe(75);
    expectInterruptedAt(employee.lastBreakAtFacilityTick, started, state.facilityTick);
  });

  it.each(["break", "gym"] as const)("loads and finishes a legacy 30-minute %s task with its frozen +5", kind => {
    const source = fixture(kind);
    let state: GameState = legacySave(acceptBreak(legacySave(source, { moods: { [source.employees[0]!.id]: 60 } })));
    const accepted = state.employees[0]!.facilityTask!;
    accepted.workMinutesRemaining = 30;
    accepted.roomUpgradeBreakBenefit!.baselineMoraleGain = 5;
    accepted.roomUpgradeBreakBenefit!.moraleGain = 5;
    state = deserializeGameState(serializeGameState(state), context);
    expect(state.employees[0]!.facilityTask?.workMinutesRemaining).toBe(30);
    for (let i = 0; i < 150 && state.employees[0]!.facilityTask; i++) support(state);
    expect(state.employees[0]!.morale).toBe(65);
    const at = state.employees[0]!.lastBreakAtFacilityTick;
    state = deserializeGameState(serializeGameState(state), context); support(state, 5);
    expect(state.employees[0]).toMatchObject({ morale: 65, lastBreakAtFacilityTick: at, facilityTask: null });
  });

  it.each(["break", "gym"] as const)("preserves the quoted +12 of an already-accepted preview %s task", kind => {
    const source = fixture(kind);
    let state: GameState = legacySave(acceptBreak(legacySave(source, { moods: { [source.employees[0]!.id]: 60 } })));
    const quote = state.employees[0]!.facilityTask!.roomUpgradeBreakBenefit!;
    quote.baselineMoraleGain = quote.moraleGain = 12;
    state = deserializeGameState(serializeGameState(state), context);
    for (let i = 0; i < 150 && state.employees[0]!.facilityTask; i++) support(state);
    expect(state.employees[0]!.morale).toBe(72);
  });

  it("loads and abandons an already-walking legacy gym task for newly queued care", () => {
    let state: GameState = legacySave(acceptBreak(legacySave(fixture("gym"))));
    const started = state.employees[0]!.facilityTask!.startedAtFacilityTick;
    state.employees[0]!.facilityTask!.workMinutesRemaining = 30;
    state.employees[0]!.facilityTask!.roomUpgradeBreakBenefit!.baselineMoraleGain = 5;
    state.employees[0]!.facilityTask!.roomUpgradeBreakBenefit!.moraleGain = 5;
    state = deserializeGameState(serializeGameState(state), context);
    care(state); support(state);
    expect(state.employees[0]).toMatchObject({ morale: 75, facilityTask: null });
    expectInterruptedAt(state.employees[0]!.lastBreakAtFacilityTick, started, state.facilityTick);
  });

  it("still rejects a saved gym duration above the supported legacy bound", () => {
    // Morale/pay design 184, 188–190: freeze a genuinely accepted task first.
    const state = acceptBreak(legacySave(fixture("gym")));
    state.employees[0]!.facilityTask!.workMinutesRemaining = 31;
    expect(() => deserializeGameState(serializeGameState(state), context)).toThrow(/gym break contract/);
  });
});

describe("ongoing staff-room morale without a saved-format change", () => {
  it.each([3, 4, 5] as const)("pays busy staff once at the Level %s operating-day boundary, including reload", level => {
    let state = fixture(level === 5 ? "gym" : "break", level);
    const employee = state.employees[0]!; employee.morale = 90;
    employee.facilityTask = { kind: "perform_service", targetId: "already-assigned-care", startedAtFacilityTick: state.facilityTick, workMinutesRemaining: 1000 };
    state.facilityTick = 599;
    state = deserializeGameState(serializeGameState(state), context);
    const before = state.employees[0]!.morale;
    state = tick(state);
    expect(state.employees[0]!.morale).toBe(before + 1);
    const once = serializeGameState(state);
    state = gameReducer(state, { type: "ADVANCE_TICK", operationId: "staff.break.tick.599", advancedAtRealMs: state.createdAtRealMs + 600_000 }, context);
    expect(serializeGameState(state)).toBe(once);
    state = deserializeGameState(once, context); state = tick(state);
    expect(state.employees[0]!.morale).toBe(before + 1);
  });

  it("uses only the best operational upgraded room, without stacking a gym and Break Room", () => {
    const state = createBreakBenefitClinic(5, "both", context, "staff-room-best");
    const room = state.rooms.find(row => row.roomDefinitionId === "room.staff_break")!;
    const gym = state.rooms.find(row => row.roomDefinitionId === "room.staff_gym")!;
    room.upgradeLevel = 3; gym.upgradeLevel = 5;
    expect(getBestOperationalStaffRoomMoraleBonus(state, context)).toBe(5);
    state.doors = state.doors.filter(door => door.roomId !== gym.id);
    expect(getBestOperationalStaffRoomMoraleBonus(state, context)).toBe(3);
    state.doors = state.doors.filter(door => door.roomId !== room.id);
    expect(getBestOperationalStaffRoomMoraleBonus(state, context)).toBe(0);
    room.upgradeLevel = 5; state.facilityLevel = 2;
    expect(getBestOperationalStaffRoomMoraleBonus(state, context)).toBe(0);
  });

  it("clamps morale and stops future daily awards after the room loses access", () => {
    let state = fixture(); state.employees[0]!.morale = 99; state.facilityTick = 599;
    state = tick(state); expect(state.employees[0]!.morale).toBe(100);
    const room = state.rooms.find(row => row.roomDefinitionId === "room.staff_break")!;
    state.doors = state.doors.filter(door => door.roomId !== room.id);
    state.employees[0]!.morale = 90; state.facilityTick = 1199;
    state = tick(state); expect(state.employees[0]!.morale).toBe(90);
  });

  it("replays break travel, reward, cooldown and daily morale identically across reload", () => {
    const run = (reload: boolean) => {
      // Morale/pay design 188–190: reload a real active attempt as well as
      // retaining the original later comparison checkpoints.
      const { opening } = openingWithOffer(legacySave(fixture()));
      let state: GameState = deserializeGameState(serializeGameState(opening), context);
      let witnessed = false;
      for (let i = 0; i < 610; i++) {
        state = tick(state);
        if (!witnessed && takingBreak(state)) {
          witnessed = true;
          if (reload) state = deserializeGameState(serializeGameState(state), context);
        }
        if (reload && [4, 18, 300, 599].includes(i)) state = deserializeGameState(serializeGameState(state), context);
      }
      expect(witnessed).toBe(true);
      return { tick: state.facilityTick, cash: state.cashCents, employees: state.employees.map(employee => ({ morale: employee.morale,
        lastBreak: employee.lastBreakAtFacilityTick, location: employee.location, path: employee.path, pathIndex: employee.pathIndex, task: employee.facilityTask })) };
    };
    expect(run(true)).toEqual(run(false));
    expect(tuning.breakDurationMinutes).toBe(15);
  });
});
