import { expect, it } from "vitest";
import { deserializeGameState, gameReducer, getEmployeeTrainingQuote, serializeGameState, type GameCommand, type GameState, type RoomUpgradeLevel } from "../src";
import { trainingFixture } from "./employee-training-fixtures";

const employeeId = "fprices.receptionist";
// Receptionist prices on release 66 for destinations 2, 3, 4 and 5.
const release66 = [75, 150, 270, 420] as const;
const multipliers = [1, 1, 3, 5] as const;
const employee = (state: GameState) => state.employees.find(person => person.id === employeeId)!;
const fund = (state: GameState, cashCents: number) => ({ ...state, cashCents, cash: cashCents / 100 });
const enroll = (operationId: string) => ({ type: "TRAIN_EMPLOYEE", employeeId, operationId }) as const;
const dismiss = { type: "FIRE_EMPLOYEE", employeeId, operationId: "fprices.dismiss" } as const;

function applied(state: GameState, command: GameCommand) {
  const next = gameReducer(state, command);
  const receipt = next.operationReceipts[command.operationId];
  expect(receipt?.status, receipt?.message).toBe("applied");
  return next;
}

function clinicAt(level: RoomUpgradeLevel) {
  const hired = applied(trainingFixture(), {
    type: "HIRE_STAFF", staffRoleDefinitionId: "staff.receptionist", employeeId, operationId: "fprices.hire",
  });
  const state = tickUntil(hired, clinic => getEmployeeTrainingQuote(clinic, employeeId).canTrain);
  employee(state).trainingLevel = level;
  return state;
}

function tickUntil(state: GameState, done: (clinic: GameState) => boolean) {
  const deadline = state.facilityTick + 120;
  while (!done(state) && state.facilityTick < deadline) {
    const minute = state.facilityTick + 1;
    state = applied(state, { type: "ADVANCE_TICK", operationId: `fprices.tick.${minute}`, advancedAtRealMs: minute * 60_000 });
  }
  expect(done(state), "The public Training Room reaches the requested stage").toBe(true);
  return state;
}

it.each([2, 3, 4, 5] as const)("training to level %s quotes and charges the approved price and refuses one cent short", level => {
  const prior = (level - 1) as RoomUpgradeLevel;
  const state = clinicAt(prior);
  const price = release66[level - 2]! * multipliers[level - 2]!;
  const cents = price * 100;
  const short = gameReducer(fund(state, cents - 1), enroll("fprices.short"));
  const command = enroll("fprices.exact");
  const bought = gameReducer(fund(state, cents), command);
  const retried = gameReducer(bought, command);
  expect({
    quote: getEmployeeTrainingQuote(state, employeeId),
    short: [short.operationReceipts["fprices.short"]?.status, short.cashCents, employee(short).training?.targetLevel ?? null],
    bought: [bought.operationReceipts[command.operationId]?.status, bought.cashCents, employee(bought).training?.paidAmount],
    retry: [retried.cashCents, employee(retried).training?.paidAmount],
  }).toMatchObject({
    quote: { targetLevel: level, cost: price, canTrain: true },
    short: ["rejected", cents - 1, null],
    bought: ["applied", 0, price],
    retry: [0, price],
  });
});

function reopenLegacyEnrollment() {
  const opening = clinicAt(4);
  const queued = applied(opening, enroll("fprices.legacy.payment"));
  // Recreate the released already-paid request and cash balance before decoding.
  const oldPayment = release66[3];
  employee(queued).training!.paidAmount = oldPayment;
  const saved = fund(queued, opening.cashCents - oldPayment * 100);
  const reopened = deserializeGameState(serializeGameState(saved));
  expect(reopened.cashCents).toBe(saved.cashCents);
  expect(employee(reopened).trainingLevel).toBe(4);
  expect(getEmployeeTrainingQuote(reopened, employeeId)).toMatchObject({ status: "queued", targetLevel: 5, cost: oldPayment });
  return reopened;
}

it("finishes an old paid level-five request after reload at its original payment", () => {
  const opened = reopenLegacyEnrollment();
  const trained = tickUntil(opened, state => employee(state).trainingLevel === 5);
  expect(trained.cashCents).toBe(opened.cashCents);
  const loaded = deserializeGameState(serializeGameState(trained));
  expect(employee(loaded).trainingLevel).toBe(5);
  expect(loaded.cashCents).toBe(opened.cashCents);
});

it("refunds exactly the old payment once on dismissal of a reopened unstarted request", () => {
  const opened = reopenLegacyEnrollment();
  const fired = applied(opened, dismiss);
  expect(fired.cashCents - opened.cashCents).toBe(release66[3] * 100);
  expect(fired.employees.some(person => person.id === employeeId)).toBe(false);
  expect(gameReducer(fired, dismiss).cashCents).toBe(fired.cashCents);
});

it("refunds exactly the new payment on dismissal while walking to training", () => {
  const opening = clinicAt(3);
  const queued = applied(opening, enroll("fprices.new.payment"));
  const walking = tickUntil(queued, state => employee(state).training?.stage === "walking_to_training");
  const opened = deserializeGameState(serializeGameState(walking));
  expect(employee(opened).training).toMatchObject({ stage: "walking_to_training", startedAtFacilityTick: null });
  const fired = applied(opened, dismiss);
  const paid = release66[2] * multipliers[2] * 100;
  expect({
    charged: opening.cashCents - queued.cashCents,
    refunded: fired.cashCents - opened.cashCents,
    afterReplay: gameReducer(fired, dismiss).cashCents,
  }).toEqual({ charged: paid, refunded: paid, afterReplay: opening.cashCents });
});

it("keeps the old payment on dismissal once the employee starts seated work", () => {
  const opened = reopenLegacyEnrollment();
  const seated = tickUntil(opened, state => employee(state).training?.stage === "training");
  expect(employee(seated).training?.startedAtFacilityTick).toBeTypeOf("number");
  expect(applied(seated, dismiss).cashCents).toBe(seated.cashCents);
});
