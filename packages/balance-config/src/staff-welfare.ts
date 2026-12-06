import { STAFF_BREAK_OPPORTUNITY } from "./staff-breaks";

/** Native saves express outstanding pay pressure in integer micro-points. */
export const PAY_STRAIN_UNITS_PER_POINT = 1_000_000;
export const MAX_PAY_STRAIN_POINTS = 80;

/** Editorial simulation weights. */
export const STAFF_WELFARE_POLICY = {
  breaks: STAFF_BREAK_OPPORTUNITY,
  pay: {
    trainingPremiumPerTier: 0.05,
    tenurePremiumPerDay: 0.01,
    tenureGraceDays: 2,
    maximumTenurePremium: 0.20,
    initialGraceDays: 2,
    reviewGraceDays: 2,
    reviewPenaltyPerDay: 1.5,
    maximumReviewPenalty: 16,
    deficitTargetPoints: 100,
    maximumStrainPoints: MAX_PAY_STRAIN_POINTS,
    baseStrainPerDay: 0.5,
    deficitStrainPerDay: 8,
    surplusCushion: 8,
    recoveryPerDay: 4,
  },
  resignation: {
    warningMorale: 55,
    recoveryMorale: 60,
    riskMorale: 45,
    criticalMorale: 25,
    noticeShifts: 2,
    riskBasisPoints: 1_000,
    criticalBasisPoints: 2_500,
  },
} as const;
