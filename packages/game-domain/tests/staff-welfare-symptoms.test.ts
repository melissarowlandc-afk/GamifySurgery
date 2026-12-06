import { describe, expect, it, vi } from "vitest";
import {
  createInitialGameState, gameReducer, getEmployeeEffectiveMorale, getFounderBreakSeatClaim, getLevelThreeBreakSeatTarget,
  isEmployeeAssignedToOperationalRoom, isRoomOperationalForFacilityWork, LEVEL_THREE_BREAK_SEATS,
  type GameState,
} from "../src";
import * as randomness from "../src/randomness";
import * as tickCloning from "../src/tickStateClone";
import {
  advance, apply, breakClinic, breakOpportunity, breakTask, breakTravelBound, context, day,
  expectedHourlyPay, hire, legacySave, member, native, openingPayInterval, ownerScaleClinic,
  person, quietClinic, roleOf, shortBreakSeed, until, wage, wing,
} from "./staff-welfare.fixture";

const peer = "synthetic.staff.peer";
const morale = (state: GameState, id = person) => getEmployeeEffectiveMorale(state, member(state, id));
const employeeTerms = (state: GameState, id = person) => {
  const row = member(state, id);
  return [row.salaryPerExpenseInterval, row.morale, row.payHighWater, row.payReviewAtTick, row.payStrainU, row.resignationNotice];
};

describe("manual wages and settled morale", () => {
  it("pays all ten shifts at the chosen minimum, loses morale despite upgraded comfort and recovers on a catch-up raise", () => {
    let state = quietClinic("max-comfort", 5);
    wing(state, ["staff_break", "coffee_kiosk", "founder_office"]);
    for (const room of state.rooms.filter(room => /staff_break|coffee_kiosk|founder_office/.test(room.roomDefinitionId))) {
      expect(isRoomOperationalForFacilityWork(state, room.id, context)).toBe(true);
      for (let level = 2; level <= 5; level++) {
        state = apply(state, { type: "UPGRADE_ROOM", roomId: room.id, operationId: `comfort.${room.id}.${level}` });
      }
    }
    state = native(legacySave(hire(state), { moods: { [person]: 100 } }));
    const role = roleOf(state);
    const cut = wage(state, role.minimumSalaryPerExpenseInterval);
    const firstMorale = morale(cut);
    const firstExpenses = cut.totalOperatingExpenses;
    state = cut;
    for (let shift = 1; shift <= 10; shift++) {
      state = advance(state, day);
      expect(member(state).salaryPerExpenseInterval).toBe(role.minimumSalaryPerExpenseInterval);
      expect(state.cashCents).toBeGreaterThan(0);
    }
    expect(state.totalOperatingExpenses).toBeGreaterThan(firstExpenses);
    expect(state.cashCents).toBe(cut.cashCents - Math.round((state.totalOperatingExpenses - firstExpenses) * 100));
    expect(member(state).morale, "comfort can fill the wellbeing meter").toBe(100);
    expect(morale(state), "funded low wages erode effective morale even at full wellbeing").toBeLessThan(firstMorale);
    const raised = wage(state, role.maximumSalaryPerExpenseInterval);
    expect(morale(raised)).toBe(100);
    expect(member(raised).payStrainU ?? 0).toBe(0);
    expect(raised.cashCents).toBe(state.cashCents); // wages accrue on subsequent playing minutes
  });

  it("caps the shared quote at the highest valid salary-grid point when the balance ceiling is tight", async () => {
    const state = legacySave(hire(quietClinic("salary-cap")), { tick: 25 * day });
    const role = roleOf(state);
    const maximum = role.salaryPerExpenseInterval + role.salaryAdjustmentStep - 1;
    const constrained = { ...role, maximumSalaryPerExpenseInterval: maximum };
    const custom = { ...context, balanceRelease: { ...context.balanceRelease, facility: { ...context.balanceRelease.facility,
      staffRoleDefinitions: context.balanceRelease.facility.staffRoleDefinitions.map(item => item.id === role.id ? constrained : item) } } };
    const { getEmployeePayQuote } = await import("../src/staff-welfare");
    expect(getEmployeePayQuote(state, member(state), context).expectedHourlyPay).toBeGreaterThan(role.salaryPerExpenseInterval);
    expect(getEmployeePayQuote(state, member(state), custom).expectedHourlyPay).toBe(expectedHourlyPay(member(state), constrained, state.facilityTick));
  });

  it("gives a late hire two personal active shifts of grace in an already adopted clinic", () => {
    let state = quietClinic("late-hire");
    wing(state, ["evs_closet"]);
    const opening = advance(hire(state, "staff.receptionist", peer)) as ReturnType<typeof native>;
    expect(opening.staffWelfareStartedAtTick, "the first accepted play adopted the campaign").toBe(0);
    const aged = legacySave(opening, { tick: 5 * day + 41 });
    aged.staffWelfareStartedAtTick = opening.staffWelfareStartedAtTick;
    state = hire(native(aged), "staff.evs_worker");
    const initial = wage(state, roleOf(state).minimumSalaryPerExpenseInterval);
    state = advance(initial, 2 * day, "personal-grace");
    expect(member(state).payStrainU ?? 0).toBe(0);
    expect(morale(state)).toBe(morale(initial));
    state = advance(state, day, "after-personal-grace");
    expect(morale(state)).toBeLessThan(morale(initial));
    expect(member(state).salaryPerExpenseInterval).toBe(member(initial).salaryPerExpenseInterval);
  });

  it("charges 599 minutes at old pay and one at the restored rate without erasing pressure", () => {
    const mature = legacySave(hire(quietClinic("old-minute")), { tick: 3 * day });
    mature.staffWelfareStartedAtTick = 0;
    const role = roleOf(mature);
    const low = wage(mature, role.minimumSalaryPerExpenseInterval);
    const expected = openingPayInterval(low);
    const before = advance(low, day - 1);
    const restored = wage(before, role.salaryPerExpenseInterval);
    expect(member(restored).payStrainU ?? 0, "quantized old wages for every minute before the late restoration").toBe(expected.pressureBeforeRestore);
    expect(member(restored).payReviewAtTick).toBe(member(low).payReviewAtTick);
    expect(member(restored).payHighWater).toBeUndefined();
    const oneAtNewRate = advance(restored);
    const allAtOldRate = advance(before);
    expect(member(oneAtNewRate).payStrainU).toBe(expected.pressureAfterRestore);
    const incurred = (state: GameState) => Math.round(state.totalOperatingExpenses * 100) * 60 + state.operatingAccrualSixtiethCents;
    expect(incurred(oneAtNewRate) - incurred(allAtOldRate)).toBe((role.salaryPerExpenseInterval - role.minimumSalaryPerExpenseInterval) * 100);
    expect((oneAtNewRate as ReturnType<typeof native>).staffWelfareSettledAtTick).toBeUndefined();
  });

  it("gets the same integer pay pressure when unrelated pay events partition the active shift", () => {
    let start = quietClinic("partition");
    wing(start, ["evs_closet"]);
    const mature = legacySave(hire(hire(start), "staff.evs_worker", peer), { tick: 3 * day });
    mature.staffWelfareStartedAtTick = 0;
    start = wage(mature, roleOf(mature).minimumSalaryPerExpenseInterval);
    const oldInterval = openingPayInterval(start);
    const whole = advance(start, day);
    expect(member(whole).payStrainU ?? 0).toBe(oldInterval.pressureBeforeRestore / (day - 1) * day);
    let split = start;
    const role = roleOf(start, peer);
    for (let elapsed = 0; elapsed < day; elapsed++) {
      split = advance(split);
      if (elapsed % 37 === 0) {
        const current = member(split, peer).salaryPerExpenseInterval;
        split = wage(split, current === role.salaryPerExpenseInterval ? role.minimumSalaryPerExpenseInterval : role.salaryPerExpenseInterval, peer);
      }
    }
    expect(Number.isSafeInteger(member(split).payStrainU)).toBe(true);
    expect(employeeTerms(split)).toEqual(employeeTerms(whole));
    expect(morale(split)).toBe(morale(whole));
  });

  it("makes a bulk raise and immediate grid steps equivalent and fences repeat, cut and invalid commands", () => {
    const mature = legacySave(hire(quietClinic("manual-grid")), { tick: 3 * day + 41 });
    mature.staffWelfareStartedAtTick = 0;
    const role = roleOf(mature);
    const low = advance(wage(mature, role.minimumSalaryPerExpenseInterval), 1);
    const top = role.maximumSalaryPerExpenseInterval;
    const bulk = wage(low, top, person, "welfare.bulk");
    let steps = low;
    for (let next = role.minimumSalaryPerExpenseInterval + role.salaryAdjustmentStep; next <= top; next += role.salaryAdjustmentStep) {
      steps = wage(steps, next);
    }
    expect(employeeTerms(bulk)).toEqual(employeeTerms(steps));
    expect(member(bulk).payReviewAtTick).toBe(low.facilityTick);
    const later = advance(bulk);
    const cut = wage(later, top - role.salaryAdjustmentStep);
    expect(member(cut).payHighWater).toBe(top);
    const replay = wage(cut, top, person, "welfare.bulk");
    expect(employeeTerms(replay)).toEqual(employeeTerms(cut));
    expect(replay.cashCents).toBe(cut.cashCents);
    const restored = wage(replay, top);
    expect(member(restored).payHighWater).toBeUndefined();
    expect(member(restored).payReviewAtTick).toBe(member(later).payReviewAtTick);
    expect(member(restored).payStrainU).toBe(member(cut).payStrainU);
    expect(morale(restored)).toBeLessThanOrEqual(morale(later));

    const same = wage(restored, top, person, "welfare.same-value");
    const invalid = gameReducer(same, { type: "SET_EMPLOYEE_SALARY", employeeId: person,
      salaryPerExpenseInterval: top + 1, operationId: "welfare.invalid" }, context);
    expect(invalid.operationReceipts["welfare.invalid"]?.status).toBe("rejected");
    for (const next of [same, invalid]) {
      expect(employeeTerms(next)).toEqual(employeeTerms(restored));
      expect(next.cashCents).toBe(restored.cashCents);
      expect((next as ReturnType<typeof native>).staffWelfareSettledAtTick).toBe((restored as ReturnType<typeof native>).staffWelfareSettledAtTick);
    }
  });
});

function completedBreak(before: GameState, after: GameState, id = person): boolean {
  const employee = member(before, id);
  return employee.pathIndex === employee.path.length - 1 && breakTask(before, id)?.workMinutesRemaining === 1 &&
    breakTask(after, id) === undefined && member(after, id).lastBreakAtFacilityTick === after.facilityTick;
}

describe("real break attempts and completed seated work", () => {
  it("calibrates happy shift opportunities and witnesses a seated completion and a seeded miss across native replay", () => {
    const population = Array.from({ length: 20 }, (_, index) => `welfare.happy.${index}`);
    const opportunities = population.map(seed => breakOpportunity(seed, person, 1, 4_000));
    const selected = opportunities.filter((offset): offset is number => offset !== undefined);
    // At shift one the 25% base chance also earns the 15-point fatigue bonus.
    // Record selection separately from the route/seated time needed to finish.
    expect(selected.length).toBeGreaterThanOrEqual(3);
    expect(selected.length).toBeLessThanOrEqual(17);
    const target = shortBreakSeed(person, 1, 4_000, 12);
    const checkpoint = breakClinic(target.seed);
    const travel = breakTravelBound(checkpoint);
    console.info("welfare happy opportunities", JSON.stringify({ selected: selected.length, trials: population.length,
      canFinishBeforeClose: selected.filter(offset => offset + travel < day).length, latestOffset: Math.max(...selected) }));
    let state: GameState = checkpoint;
    let starts = 0, completions = 0, seated = 0;
    let restored: GameState | undefined;
    for (let elapsed = 0; elapsed <= target.offset + travel; elapsed++) {
      const next = advance(state);
      const before = breakTask(state), after = breakTask(next);
      if (restored) {
        restored = advance(restored);
        expect(member(restored)).toEqual(member(next));
      }
      if (!before && after) {
        expect(morale(next)).toBe(100);
        expect(after.workMinutesRemaining).toBe(context.balanceRelease.environment.levelThreeSupport.breakDurationMinutes);
        starts++;
        restored = native(next);
      }
      if (before && after && before.workMinutesRemaining > after.workMinutesRemaining) seated++;
      if (completedBreak(state, next)) completions++;
      state = next;
    }
    expect(starts, "a seeded opportunity at 100 produces real travel").toBe(1);
    expect(completions).toBe(1);
    expect(seated + completions).toBe(context.balanceRelease.environment.levelThreeSupport.breakDurationMinutes);
    expect(morale(state)).toBe(100);

    const missed = breakClinic(population[opportunities.indexOf(undefined)]!);
    let elapsing: GameState = advance(missed);
    for (let elapsed = 1; elapsed < day; elapsed++) {
      if (elapsed === Math.floor(day / 2)) elapsing = native(elapsing);
      expect(breakTask(elapsing)).toBeUndefined();
      if (elapsed + 1 < day) elapsing = advance(elapsing);
    }
    expect(member(elapsing).lastBreakAtFacilityTick).toBeNull();
  });

  it("observes the one-attempt idle recovery ceiling across a full low-morale employee-day", () => {
    const target = shortBreakSeed(person, 1, 10_000, 12);
    let state: GameState = breakClinic(target.seed, 65);
    let starts = 0, completed = 0;
    for (let elapsed = 0; elapsed < day; elapsed++) {
      const next = advance(state);
      if (!breakTask(state) && breakTask(next)) starts++;
      if (completedBreak(state, next)) completed++;
      state = next;
    }
    console.info("welfare idle recovery employee-day", JSON.stringify({ starts, completed, employeeDays: 1 }));
    expect(starts).toBe(1);
    expect(completed).toBe(1);
  });

  it.each(["walking", "seated"] as const)("gives check-in priority over a %s break without awarding partial wellbeing", phase => {
    const target = shortBreakSeed(person, 1, 10_000, 12);
    let state: GameState = breakClinic(target.seed, 74);
    state = until(state, target.offset + breakTravelBound(state), candidate => {
      const employee = member(candidate);
      const task = breakTask(candidate);
      if (!task) return false;
      return phase === "walking" ? employee.pathIndex < employee.path.length - 1 :
        task.workMinutesRemaining < context.balanceRelease.environment.levelThreeSupport.breakDurationMinutes;
    }, phase);
    const before = member(state).morale;
    const started = breakTask(state)!.startedAtFacilityTick;
    const id = "synthetic.break-checkin";
    const caseId = Object.values(createInitialGameState(context, { createdAtRealMs: 0 }).encounters)[0]!.frozenCase.id;
    state = apply(state, { type: "ADMIT_PATIENT", encounterId: id, caseId, patientDisplayName: "Synthetic check-in", arrivalClass: "routine",
      operationId: `welfare.interrupt.${phase}` });
    state = advance(state);
    expect(breakTask(state)).toBeUndefined();
    expect(member(state).morale).toBe(before);
    expect(member(state).lastBreakAtFacilityTick).toBeGreaterThanOrEqual(started);
    expect(member(state).lastBreakAtFacilityTick).toBeLessThanOrEqual(state.facilityTick);
    state = until(state, day, candidate => candidate.encounters[id]?.checkInStatus === "checked_in", "actual check-in");
    expect(state.encounters[id]?.checkInStatus).toBe("checked_in");
  });

  it("uses only the strongest reachable passive room and gives a disconnected clinic no benefit", () => {
    let state = quietClinic("passive");
    wing(state, ["staff_break", "staff_break", "staff_break"]);
    state = apply(state, { type: "UPGRADE_ROOM", roomId: "welfare.staff_break.1", operationId: "welfare.best-passive" });
    state = native(legacySave(hire(state), { tick: day - 1, moods: { [person]: 75 } }));
    const cutAccess = (ids: string[]) => ids.reduce((clinic, id) => apply(clinic,
      { type: "REMOVE_DOOR", doorId: `door.${id}`, operationId: `welfare.block.${id}` }), state);
    const ids = state.rooms.filter(room => room.roomDefinitionId === "room.staff_break").map(room => room.id);
    const all = advance(state);
    const best = advance(cutAccess(ids.filter(id => id !== "welfare.staff_break.1")));
    expect(member(all).morale).toBeGreaterThan(member(state).morale);
    expect(member(all).morale).toBe(member(best).morale);
    const none = advance(cutAccess(ids), breakTravelBound(state));
    expect(member(none).morale).toBe(member(state).morale);
    expect(member(none).lastBreakAtFacilityTick ?? null).toBeNull();
    expect(breakTask(none)).toBeUndefined();
  });

  it("uses unique claims in a clustered 49-person roster, including Founder and gym, and rebuilds after room loss", () => {
    const initial = ownerScaleClinic();
    expect(initial.employees).toHaveLength(49);
    expect(initial.rooms).toHaveLength(175);
    const breakRooms = initial.rooms.filter(room => room.roomDefinitionId === "room.staff_break");
    expect(breakRooms).toHaveLength(3);
    const gym = initial.rooms.find(room => room.roomDefinitionId === "room.staff_gym")!;
    expect(initial.employees.every(employee => isEmployeeAssignedToOperationalRoom(initial, employee.id, context))).toBe(true);
    const moods = Object.fromEntries(initial.employees.map(employee => [employee.id, 70]));
    let state: GameState = native(legacySave(initial, { moods }));
    const founderRoom = breakRooms[0]!;
    const seatId = LEVEL_THREE_BREAK_SEATS[0]!.id;
    const location = getLevelThreeBreakSeatTarget(state, founderRoom, seatId, context)!;
    state = apply(state, { type: "SEAT_FOUNDER_IN_CHAIR", operationId: "welfare.founder-claim", roomInstanceId: founderRoom.id, location, seatId });
    expect(getFounderBreakSeatClaim(state)).toEqual({ roomId: founderRoom.id, seatId });

    const claims = (candidate: GameState) => {
      const founder = getFounderBreakSeatClaim(candidate);
      const staff = candidate.employees.flatMap(employee => {
        const task = breakTask(candidate, employee.id);
        return task ? [{ id: employee.id, roomId: task.targetId, seatId: task.seatId }] : [];
      });
      const seats = founder ? [...staff, founder] : staff;
      expect(new Set(seats.map(seat => `${seat.roomId}/${seat.seatId}`)).size).toBe(seats.length);
      return staff;
    };
    const seen = new Set<string | undefined>();
    for (let minute = 0; minute < day && seen.size < breakRooms.length; minute++) {
      state = advance(state);
      for (const claim of claims(state)) if (claim.roomId !== gym.id) seen.add(claim.roomId);
    }
    expect(seen.size).toBe(breakRooms.length);
    const remainingClaim = claims(state).find(claim => breakRooms.some(room => room.id === claim.roomId))!;
    const roomToKeep = remainingClaim.roomId!;
    const witness = remainingClaim.id;
    expect(breakTask(state, witness)?.targetId).toBe(roomToKeep);
    const removed = new Set([...breakRooms.map(room => room.id), gym.id].filter(id => id !== roomToKeep));
    state = apply(state, { type: "MOVE_FOUNDER", destination: initial.environment.founderLocation, operationId: "welfare.founder-release" });
    for (const roomId of removed) {
      // Use the existing room-sale path. Occupied doors legitimately cannot
      // be deleted until routes clear, while room sales release staff breaks.
      state = apply(state, { type: "SELL_ROOM", roomId, operationId: `welfare.scale.sell.${roomId}` });
    }
    const employee = member(state, witness);
    const workBound = Math.ceil((employee.path.length - 1 - employee.pathIndex) /
      context.balanceRelease.facility.characterTravelTilesPerTick) + breakTask(state, witness)!.workMinutesRemaining + 2;
    let restored: GameState = native(state);
    let completed = 0, completedAfterReload = 0;
    for (let minute = 0; minute < workBound; minute++) {
      const before = state, beforeReload = restored;
      state = advance(before);
      const seats = claims(state);
      expect(seats.every(seat => seat.roomId === roomToKeep)).toBe(true);
      expect(seats.length).toBeLessThanOrEqual(LEVEL_THREE_BREAK_SEATS.length);
      restored = advance(restored);
      expect(claims(restored).every(seat => seat.roomId === roomToKeep)).toBe(true);
      expect(breakTask(restored, witness)).toEqual(breakTask(state, witness));
      if (completedBreak(before, state, witness)) completed++;
      if (completedBreak(beforeReload, restored, witness)) completedAfterReload++;
      if (completed || completedAfterReload) {
        expect(breakTask(state, witness)).toBeUndefined();
        expect(breakTask(restored, witness)).toBeUndefined();
      }
    }
    expect(completed, "staff finishes work in the remaining reachable room after the sale and reload").toBe(1);
    expect(completedAfterReload).toBe(1);
    // A separate arm preserves the same grown roster but lets only the gym run.
    let gymOnly: GameState = legacySave(initial, { moods });
    for (const door of gymOnly.doors.filter(door => breakRooms.some(room => room.id === door.roomId))) {
      gymOnly = apply(gymOnly, { type: "REMOVE_DOOR", doorId: door.id, operationId: `welfare.gym.cut.${door.id}` });
    }
    gymOnly = until(gymOnly, day, candidate => candidate.employees.some(employee => breakTask(candidate, employee.id)?.targetId === gym.id), "reachable gym");
    const gymClaims = claims(gymOnly);
    expect(gymClaims.every(seat => seat.roomId === gym.id)).toBe(true);
    expect(gymClaims.length).toBeLessThanOrEqual(2);
  });

  it("visits welfare candidates and draws at the shift event with no cooldown or RNG work on quiet minutes", () => {
    const eligible = breakClinic(shortBreakSeed(person, 1, 4_000, 12).seed);
    const coolingDown = breakClinic("quiet-counters", 94);
    member(coolingDown).lastBreakAtFacilityTick = coolingDown.facilityTick;
    const readIds = new Set<string>();
    let reads = 0, draws = 0, copying = false;
    const cleanup: (() => void)[] = [];
    const observe = (state: GameState) => {
      for (const row of state.employees) {
        let last = row.lastBreakAtFacilityTick;
        Object.defineProperty(row, "lastBreakAtFacilityTick", { configurable: true, enumerable: true,
          get: () => { if (!copying) { readIds.add(row.id); reads++; } return last; }, set: value => { last = value; } });
        cleanup.push(() => Object.defineProperty(row, "lastBreakAtFacilityTick", { value: last, writable: true, enumerable: true, configurable: true }));
      }
    };
    const clone = tickCloning.cloneTickState;
    const cloned = vi.spyOn(tickCloning, "cloneTickState").mockImplementation((...args) => {
      copying = true;
      let next;
      try { next = clone(...args); } finally { copying = false; }
      observe(next);
      return next;
    });
    const isWelfare = (stream: string) => stream === "staff_welfare_breaks" || stream === "staff_welfare_resignations";
    const originalInteger = randomness.deterministicInteger;
    const integer = vi.spyOn(randomness, "deterministicInteger").mockImplementation((...args) => {
      if (isWelfare(args[1])) draws++;
      return originalInteger(...args);
    });
    const originalRandom = randomness.createDeterministicRandom;
    const random = vi.spyOn(randomness, "createDeterministicRandom").mockImplementation((...args) => {
      const source = originalRandom(...args);
      if (!isWelfare(args[1])) return source;
      return { integer: limit => { draws++; return source.integer(limit); }, nextUint32: () => { draws++; return source.nextUint32(); } };
    });
    const minute = (state: GameState) => {
      try { observe(state); return advance(state); }
      finally { for (const restore of cleanup.splice(0)) restore(); }
    };
    try {
      minute(eligible);
      const shift = { candidateVisits: readIds.size, draws };
      let state = minute(coolingDown);
      reads = draws = 0;
      const quietMinutes = context.balanceRelease.economy.postingIntervalMinutes - 1;
      for (let i = 0; i < quietMinutes; i++) state = minute(state);
      console.info("welfare work boundary", JSON.stringify({ shift, quietMinutes, quietReads: reads, quietDraws: draws }));
      expect.soft(shift.draws, "a real shift event consumes the documented welfare RNG").toBeGreaterThan(0);
      expect.soft(shift.candidateVisits).toBe(eligible.employees.length);
      expect.soft(draws).toBe(0);
      expect(reads).toBe(0);
    } finally { cloned.mockRestore(); integer.mockRestore(); random.mockRestore(); }
  });
});
