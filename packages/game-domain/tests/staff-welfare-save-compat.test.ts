import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  applyGameEvidenceCommand, createGameEvidenceCheckpoint, gameEvidenceDelta, gameReducer, getConceptReviewCount,
  importGameEvidence, restoreGameEvidenceJournal, serializeGameState, type GameState,
} from "../src";
import { advance, context, day, earnReview, hire, legacySave, member, native, ownerScaleClinic, person, quietClinic, roleOf, wage } from "./staff-welfare.fixture";

const bytes = (state: GameState) => Buffer.byteLength(serializeGameState(state), "utf8");
const acceptedProgress = (state: GameState) => ({
  tick: state.facilityTick, cash: state.cashCents, accrued: state.operatingAccrualSixtiethCents,
  salary: member(state).salaryPerExpenseInterval, identity: member(state).appearance, tier: member(state).trainingLevel,
  histories: JSON.stringify(state.learningHistories),
  conceptReviewCounts: Object.values(state.learningHistories).map(getConceptReviewCount),
  expenses: state.totalOperatingExpenses, income: state.serviceIncomeReceipts, fsrsIntents: state.reviewIntents,
});

describe("native welfare migration and continuation", () => {
  it("loads a mature old clinic without writing welfare fields and preserves salary, cash, identity and cards", () => {
    const old = legacySave(hire(quietClinic("legacy-control")), { tick: 27 * day + 9, moods: { [person]: 40 } });
    const loaded = native(old);
    expect(acceptedProgress(loaded)).toEqual(acceptedProgress(old));
    expect(Object.hasOwn(loaded, "staffWelfareStartedAtTick")).toBe(false);
    expect(Object.hasOwn(loaded, "staffWelfareSettledAtTick")).toBe(false);
    for (const key of ["payReviewAtTick", "payStrainU", "payHighWater", "resignationNotice"]) {
      expect(Object.hasOwn(member(loaded), key)).toBe(false);
    }
  });

  it("adopts a legacy save once on accepted play, with a fresh notice and no new dated facts on reopen", () => {
    const old = legacySave(hire(quietClinic("adopt-once")), { tick: 27 * day + 9, moods: { [person]: 40 } });
    const loaded = native(old);
    const rejected = gameReducer(loaded, { type: "SET_EMPLOYEE_SALARY", employeeId: person,
      salaryPerExpenseInterval: roleOf(old).maximumSalaryPerExpenseInterval + 1, operationId: "welfare.invalid-before-adoption" }, context);
    expect(rejected.operationReceipts["welfare.invalid-before-adoption"]?.status).toBe("rejected");
    expect(Object.hasOwn(rejected, "staffWelfareStartedAtTick")).toBe(false);

    const direct = advance(old) as ReturnType<typeof native>;
    const fromReader = advance(loaded) as ReturnType<typeof native>;
    expect(direct.staffWelfareStartedAtTick).toBe(old.facilityTick);
    expect(fromReader.staffWelfareStartedAtTick).toBe(old.facilityTick);
    expect(member(fromReader).resignationNotice).toEqual([old.facilityTick]);
    expect(member(direct)).toEqual(member(fromReader));
    expect(acceptedProgress(direct)).toEqual(acceptedProgress(fromReader));
    const continued = advance(native(native(fromReader))) as ReturnType<typeof native>;
    expect(continued.staffWelfareStartedAtTick).toBe(old.facilityTick);
    expect(member(continued).resignationNotice).toEqual([old.facilityTick]);
    expect(continued.events.some(event => event.type === "staff_quit")).toBe(false);
    expect(acceptedProgress(continued).histories).toBe(acceptedProgress(old).histories);
  });

  it("rejects corrupt present facts via the actual native reader", () => {
    const original = native(legacySave(hire(quietClinic("corrupt")), { tick: 10 * day }));
    original.staffWelfareStartedAtTick = 0;
    for (const [location, key, value] of [
    ["campaign", "staffWelfareStartedAtTick", -1], ["campaign", "staffWelfareStartedAtTick", null],
    ["campaign", "staffWelfareSettledAtTick", 10 * day + 1], ["campaign", "staffWelfareSettledAtTick", 2.5],
    ["employee", "payReviewAtTick", 10 * day + 1], ["employee", "payReviewAtTick", -1],
    ["employee", "payStrainU", -1], ["employee", "payStrainU", 80_000_001], ["employee", "payStrainU", 0.5],
    ["employee", "payHighWater", 0], ["employee", "payHighWater", Number.MAX_SAFE_INTEGER],
    ["employee", "resignationNotice", []], ["employee", "resignationNotice", [10 * day + 1]],
    ["employee", "resignationNotice", [1, 0]], ["employee", "resignationNotice", [1, 3]], ["employee", "resignationNotice", [1, 1, 1]],
    ] as const) {
      const state = { ...original, employees: original.employees.map(employee => ({ ...employee })) };
      const target = location === "campaign" ? state : member(state);
      Object.assign(target, { [key]: value });
      expect.soft(() => native(state), `${location} ${key} = ${JSON.stringify(value)}`).toThrow();
    }
  });

  it("preserves mid-shift pay and pending facts through native and recorded-result evidence replay", () => {
    const old = legacySave(hire(quietClinic("split-native")), { tick: 4 * day + 43, moods: { [person]: 15 } });
    old.staffWelfareStartedAtTick = 0;
    old.staffWelfareSettledAtTick = old.facilityTick - 10;
    Object.assign(member(old), { payHighWater: roleOf(old).maximumSalaryPerExpenseInterval, payReviewAtTick: day,
      payStrainU: 8_000_000, resignationNotice: [day + 1, 1] });
    const opened = native(old);
    expect(opened.staffWelfareSettledAtTick).toBe(old.staffWelfareSettledAtTick);
    expect(member(opened)).toEqual(member(old));
    const base = createGameEvidenceCheckpoint(opened);
    const command = { type: "SET_PAUSED", paused: true, operationId: "welfare.compat.pause" } as const;
    const next = applyGameEvidenceCommand(base, command, context);
    const restored = restoreGameEvidenceJournal(base, [gameEvidenceDelta(base, next.checkpoint)]);
    const replay = importGameEvidence(restored.snapshot, restored.evidence);
    expect(serializeGameState(replay)).toBe(serializeGameState(next.state));
    expect(member(replay).resignationNotice).toEqual([day + 1, 1]);
    expect(acceptedProgress(replay)).toEqual(acceptedProgress(opened));
  });
});

describe("sparse owner-scale native save budget", () => {
  it("checks real reviewed payroll commands at the same saved prefix and the maximum pending shape", () => {
    const old = ownerScaleClinic();
    expect(old.rooms).toHaveLength(175);
    expect(old.employees).toHaveLength(49);
    const learned = earnReview(old, "native-budget");
    const card = learned.state.learningHistories[learned.concept]!;
    expect(getConceptReviewCount(card)).toBe(1);
    let reviewed = learned.state as ReturnType<typeof native>;
    for (const employee of old.employees) {
      const role = roleOf(reviewed, employee.id);
      reviewed = wage(reviewed, role.maximumSalaryPerExpenseInterval, employee.id) as ReturnType<typeof native>;
    }
    const without = bytes(legacySave(reviewed));
    const withReview = bytes(reviewed);
    console.info("welfare command-generated native prefix", JSON.stringify({ tick: reviewed.facilityTick, without, withReview,
      delta: withReview - without, reviewedCards: getConceptReviewCount(card), dueAtMs: card.card.dueAtMs }));
    expect(reviewed.employees.every(employee => employee.payReviewAtTick === reviewed.facilityTick)).toBe(true);
    expect(withReview - without).toBeLessThanOrEqual(49 * 45 + 68);
    const reopened = native(reviewed);
    expect(reopened.staffWelfareStartedAtTick).toBe(reviewed.staffWelfareStartedAtTick);
    expect(reopened.staffWelfareSettledAtTick).toBe(reviewed.staffWelfareSettledAtTick);
    expect(reopened.facilityTick).toBe(reviewed.facilityTick);
    expect(reopened.cashCents).toBe(reviewed.cashCents);
    expect(reopened.operatingAccrualSixtiethCents).toBe(reviewed.operatingAccrualSixtiethCents);
    expect(JSON.stringify(reopened.learningHistories[learned.concept])).toBe(JSON.stringify(native(legacySave(learned.state)).learningHistories[learned.concept]));
    expect(reopened.learningHistories[learned.concept]?.card.dueAtMs).toBe(card.card.dueAtMs);
    expect(reopened.employees.map(employee => [employee.salaryPerExpenseInterval, employee.payReviewAtTick]))
      .toEqual(reviewed.employees.map(employee => [employee.salaryPerExpenseInterval, employee.payReviewAtTick]));

    // The stress shape sizes all legal fields without replaying every pending
    // worker. The reviewed prefix above comes entirely from actual commands.
    let worst = reviewed;
    for (const employee of reviewed.employees) {
      const role = roleOf(worst, employee.id);
      worst = wage(worst, role.maximumSalaryPerExpenseInterval - role.salaryAdjustmentStep, employee.id) as typeof worst;
    }
    worst = structuredClone(worst);
    for (const employee of worst.employees) {
      employee.payStrainU = 3_694_033;
      employee.resignationNotice = [worst.facilityTick, 2];
    }
    expect(bytes(worst) - bytes(legacySave(worst))).toBeLessThanOrEqual(4_625);
  });
});
