import { describe, expect, it } from "vitest";
import { PROTOTYPE_BALANCE_RELEASE as balance } from "./prototype-balance";
import { prototypeBalanceReleaseSchema } from "./schema";
import { STAFF_BREAK_POLICY } from "./staff-breaks";

const resignation = {
  warningMorale: 55, recoveryMorale: 60, riskMorale: 45, criticalMorale: 25,
  noticeShifts: 2, riskBasisPoints: 1_000, criticalBasisPoints: 2_500,
};

const shippedWelfare = () => (balance as typeof balance & { staffWelfare?: { resignation: typeof resignation } }).staffWelfare;

describe("validated editorial staff welfare policy", () => {
  it("registers the owner's notice and resignation thresholds and rates in the validated balance release", () => {
    expect(shippedWelfare()).toMatchObject({ resignation });
    expect(prototypeBalanceReleaseSchema.safeParse(balance).success).toBe(true);
  });

  it("rejects reversed thresholds, fractional shifts and out-of-range or reversed odds", () => {
    const welfare = shippedWelfare();
    expect(welfare, "staff welfare policy is a validated balance section").toBeDefined();
    for (const override of [
      { recoveryMorale: 54 }, { riskMorale: 56 }, { criticalMorale: 46 },
      { noticeShifts: 1.5 }, { riskBasisPoints: -1 }, { criticalBasisPoints: 10_001 }, { criticalBasisPoints: 999 },
    ]) {
      const candidate = { ...balance, staffWelfare: { ...welfare, resignation: { ...resignation, ...override } } };
      expect(prototypeBalanceReleaseSchema.safeParse(candidate).success, JSON.stringify(override)).toBe(false);
    }
  });

  it("exports the fixed native pay strain unit conversion from the welfare policy module", async () => {
    const { PAY_STRAIN_UNITS_PER_POINT } = await import("./staff-welfare");
    expect(PAY_STRAIN_UNITS_PER_POINT).toBe(1_000_000);
  });

  it("keeps the accepted room caps and seated break contract on this base", () => {
    const cap = (id: string) => balance.facility.roomDefinitions.find(room => room.id === id)?.maximumInstances;
    expect(cap("room.staff_break")).toBe(3);
    expect(cap("room.periop_recovery")).toBe(4);
    expect(STAFF_BREAK_POLICY).toMatchObject({ durationMinutes: 15, cooldownMinutes: 480, highMoraleCooldownMultiplier: 2, moraleGain: 5 });
  });
});
