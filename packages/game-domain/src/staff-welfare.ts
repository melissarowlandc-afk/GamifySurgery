import { PAY_STRAIN_UNITS_PER_POINT, type StaffRoleDefinition } from "@gamify-surgery/balance-config";
import { operatingDayMinutes } from "./alert-cadence";
import { clearPendingEmployeeExit, requestEmployeeExit } from "./employee-exit";
import { getEmployeeEffectiveMorale } from "./level-five-support";
import { wakeStaffBreakPolicy } from "./level-three-support";
import { createDeterministicRandom, deterministicInteger, RANDOM_STREAMS } from "./randomness";
import { getStaffRoleDefinition } from "./selectors";
import type { DomainContext, EmployeeState, GameState, RoomUpgradeLevel } from "./types";

type PayPolicy = DomainContext["balanceRelease"]["staffWelfare"]["pay"];

export function drawStaffBreakOpportunity(seed: string, employeeId: string, shift: number, shiftMinutes: number) {
  const random = createDeterministicRandom(seed, RANDOM_STREAMS.staffWelfareBreaks, `${employeeId}/${shift}`);
  return { chance: random.integer(10_000), tick: shift * shiftMinutes + random.integer(shiftMinutes) };
}

export function getStaffBreakBasisPoints(morale: number, minutesSinceRest: number, context: DomainContext): number {
  const policy = context.balanceRelease.staffWelfare.breaks;
  if (morale < policy.recoveryMorale) return 10_000;
  const highMorale = context.balanceRelease.environment.levelThreeSupport.breakHighMoraleThreshold;
  return policy.healthyBasisPoints +
    (morale < highMorale ? policy.lowerMoraleBonusBasisPoints : 0) +
    (minutesSinceRest >= policy.fatigueAfterMinutes ? policy.fatigueBonusBasisPoints : 0);
}

export interface EmployeePayQuote {
  expectedHourlyPay: number;
  /** The first salary on the role grid that meets the expectation. */
  fairHourlyPay: number | null;
  /** The first fair salary that would set a new personal high. */
  catchUpHourlyPay: number | null;
}

function highestGridSalary(role: StaffRoleDefinition): number {
  const minimum = role.minimumSalaryPerExpenseInterval;
  const step = role.salaryAdjustmentStep;
  return minimum + Math.floor((role.maximumSalaryPerExpenseInterval - minimum) / step) * step;
}

function expectedPay(
  employee: EmployeeState,
  role: StaffRoleDefinition,
  shiftStart: number,
  dayMinutes: number,
  policy: PayPolicy,
  trainingLevel = employee.trainingLevel,
): number {
  const daysEmployed = Math.floor((shiftStart - employee.hiredAtFacilityTick) / dayMinutes);
  const tenurePremium = Math.min(policy.maximumTenurePremium,
    policy.tenurePremiumPerDay * Math.max(0, daysEmployed - policy.tenureGraceDays));
  const trainingPremium = policy.trainingPremiumPerTier * (trainingLevel - 1);
  return Math.min(highestGridSalary(role), role.salaryPerExpenseInterval * (1 + trainingPremium + tenurePremium));
}

export function getEmployeePayQuote(state: GameState, employee: EmployeeState, context: DomainContext): EmployeePayQuote {
  const role = getStaffRoleDefinition(employee.staffRoleDefinitionId, context);
  if (!role) {
    return { expectedHourlyPay: employee.salaryPerExpenseInterval, fairHourlyPay: null, catchUpHourlyPay: null };
  }
  const dayMinutes = operatingDayMinutes(context);
  const shiftStart = state.facilityTick - state.facilityTick % dayMinutes;
  const expectedHourlyPay = expectedPay(employee, role, shiftStart, dayMinutes, context.balanceRelease.staffWelfare.pay);
  const minimum = role.minimumSalaryPerExpenseInterval;
  const step = role.salaryAdjustmentStep;
  const fairHourlyPay = minimum + Math.max(0, Math.ceil((expectedHourlyPay - minimum) / step)) * step;
  const highWater = employee.payHighWater ?? employee.salaryPerExpenseInterval;
  const nextHigh = minimum + (Math.floor((highWater - minimum) / step) + 1) * step;
  const catchUp = Math.max(fairHourlyPay, nextHigh);
  return { expectedHourlyPay, fairHourlyPay, catchUpHourlyPay: catchUp <= highestGridSalary(role) ? catchUp : null };
}

function setPayStrain(employee: EmployeeState, units: number): void {
  if (units === 0) delete employee.payStrainU;
  else employee.payStrainU = units;
}

/**
 * Settle the unchanged pay terms through the current clock. On the boundary
 * tick, use the pre-advance clock so the last minute belongs to the old shift.
 */
export function settleStaffPay(
  state: GameState,
  context: DomainContext,
  minuteStart = state.facilityTick,
  previousTrainingLevels?: ReadonlyMap<string, RoomUpgradeLevel>,
): void {
  const epoch = state.staffWelfareStartedAtTick ??= minuteStart;
  const dayMinutes = operatingDayMinutes(context);
  const shiftStart = minuteStart - minuteStart % dayMinutes;
  const defaultCursor = Math.max(epoch, shiftStart);
  const from = state.staffWelfareSettledAtTick ?? defaultCursor;
  const through = state.facilityTick;
  if (through <= from) return;

  const policy = context.balanceRelease.staffWelfare.pay;
  const derivedCursor = Math.max(epoch, through - through % dayMinutes);
  if (through === derivedCursor) delete state.staffWelfareSettledAtTick;
  const graceMinutes = policy.initialGraceDays * dayMinutes;
  // Pay changes during the initial grace cannot affect the elapsed pressure.
  // Those intervals can still be derived after a save without storing a cursor.
  if (through <= epoch + graceMinutes) return;

  const unitsPerMinute = PAY_STRAIN_UNITS_PER_POINT / dayMinutes;
  const recoveryPerMinute = Math.round(policy.recoveryPerDay * unitsPerMinute);
  let settled = false;
  for (const employee of state.employees) {
    const initialAnchor = Math.max(epoch, employee.hiredAtFacilityTick);
    const firstPayMinute = initialAnchor + graceMinutes;
    const minutes = through - Math.max(from, firstPayMinute);
    if (minutes <= 0) continue;
    const role = getStaffRoleDefinition(employee.staffRoleDefinitionId, context);
    if (!role) continue;

    const expected = expectedPay(employee, role, shiftStart, dayMinutes, policy,
      previousTrainingLevels?.get(employee.id) ?? employee.trainingLevel);
    const ratio = expected > 0 ? employee.salaryPerExpenseInterval / expected : 1;
    const deficit = Math.max(0, 1 - ratio);
    const surplus = Math.max(0, ratio - 1);
    const cushion = 1 + policy.surplusCushion * surplus;
    const lastReview = employee.payReviewAtTick ?? initialAnchor;
    const reviewAge = Math.max(0, Math.floor((shiftStart - lastReview) / dayMinutes) - policy.reviewGraceDays);
    const reviewPenalty = Math.min(policy.maximumReviewPenalty, policy.reviewPenaltyPerDay * reviewAge);
    const target = Math.round(PAY_STRAIN_UNITS_PER_POINT * Math.min(policy.maximumStrainPoints,
      policy.deficitTargetPoints * deficit + reviewPenalty / cushion));
    const growthPerMinute = Math.round((policy.baseStrainPerDay + policy.deficitStrainPerDay * deficit) / cushion * unitsPerMinute);
    const strain = employee.payStrainU ?? 0;
    const change = Math.max(-recoveryPerMinute * minutes, Math.min(growthPerMinute * minutes, target - strain));
    setPayStrain(employee, strain + change);
    settled = true;
  }
  if (settled && through !== derivedCursor) state.staffWelfareSettledAtTick = through;
}

/** Apply the historic credit after elapsed time has been settled at old pay. */
export function applyEmployeePayChange(
  state: GameState,
  employee: EmployeeState,
  salary: number,
  role: StaffRoleDefinition,
  context: DomainContext,
): boolean {
  const current = employee.salaryPerExpenseInterval;
  const highWater = employee.payHighWater ?? current;
  const pointsPerDollar = role.moralePerSalaryStep / role.salaryAdjustmentStep;
  let catchUp = false;
  if (salary < current) {
    employee.morale = Math.max(0, employee.morale - (current - salary) * pointsPerDollar);
  } else if (salary > highWater) {
    const { fairHourlyPay: fairSalary } = getEmployeePayQuote(state, employee, context);
    if (fairSalary !== null && salary >= fairSalary) {
      catchUp = true;
      // Apply the crossing step before clearing strain. Each step after the
      // crossing credits wellbeing, just as separate same-tick raises would.
      creditRaise(employee, Math.max(0, fairSalary - highWater) * pointsPerDollar);
      delete employee.payStrainU;
      const initialAnchor = Math.max(state.staffWelfareStartedAtTick ?? state.facilityTick, employee.hiredAtFacilityTick);
      if (state.facilityTick > initialAnchor) employee.payReviewAtTick = state.facilityTick;
      creditRaise(employee, (salary - Math.max(highWater, fairSalary)) * pointsPerDollar);
    } else {
      creditRaise(employee, (salary - highWater) * pointsPerDollar);
    }
  }
  employee.salaryPerExpenseInterval = salary;
  if (salary < highWater) employee.payHighWater = highWater;
  else delete employee.payHighWater;
  return catchUp;
}

function creditRaise(employee: EmployeeState, points: number): void {
  if (points <= 0) return;
  const strain = employee.payStrainU ?? 0;
  const credit = Math.round(points * PAY_STRAIN_UNITS_PER_POINT);
  const absorbed = Math.min(strain, credit);
  setPayStrain(employee, strain - absorbed);
  employee.morale = Math.min(100, employee.morale + (credit - absorbed) / PAY_STRAIN_UNITS_PER_POINT);
}

/** Evaluate after the complete recovery or loss event, including a raise. */
export function observeEmployeeWelfare(
  state: GameState, employee: EmployeeState, context: DomainContext,
  priorMorale?: number, catchUp = false, adoptionTick = state.facilityTick,
): void {
  const notice = employee.resignationNotice;
  if (notice?.[1] === 2) return;
  const policy = context.balanceRelease.staffWelfare.resignation;
  const morale = getEmployeeEffectiveMorale(state, employee);
  if (priorMorale !== undefined && priorMorale !== morale) wakeStaffBreakPolicy(state, employee.id);
  if (catchUp || morale >= policy.recoveryMorale) {
    if (notice?.[1]) clearPendingEmployeeExit(state, employee.id);
    delete employee.resignationNotice;
    if (catchUp && morale <= policy.warningMorale) employee.resignationNotice = [state.facilityTick];
  } else if (morale > policy.warningMorale) {
    if (notice && (notice[1] === 1 || priorMorale !== undefined && priorMorale <= policy.warningMorale)) {
      clearPendingEmployeeExit(state, employee.id);
      employee.resignationNotice = [state.facilityTick];
    }
  } else if (!notice || priorMorale !== undefined && priorMorale > policy.warningMorale) {
    if (notice?.[1]) clearPendingEmployeeExit(state, employee.id);
    employee.resignationNotice = [adoptionTick];
  }
}

/** Exactly one seeded opportunity per eligible advancing shift boundary. */
export function rollPaidEmployeeResignation(state: GameState, employee: EmployeeState, context: DomainContext): void {
  const notice = employee.resignationNotice;
  if (!notice || notice[1]) return;
  const policy = context.balanceRelease.staffWelfare.resignation;
  const day = operatingDayMinutes(context);
  if (state.facilityTick < (Math.ceil(notice[0] / day) + policy.noticeShifts) * day) return;
  const morale = getEmployeeEffectiveMorale(state, employee);
  if (morale > policy.riskMorale) return;
  const odds = morale <= policy.criticalMorale ? policy.criticalBasisPoints : policy.riskBasisPoints;
  if (odds > 0 && deterministicInteger(state.campaignSeed, "staff_welfare_resignations",
      `paid/${employee.id}/${notice[0]}/${state.facilityTick / day}`, 10_000) < odds) {
    requestEmployeeExit(state, employee, 1, notice[0]);
  }
}
