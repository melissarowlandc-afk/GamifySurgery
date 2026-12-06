import {
  PROTOTYPE_DOMAIN_CONTEXT,
  getEmployeeEffectiveMorale,
  getEmployeePayQuote,
  getOperatingExpensePerFacilityHour,
  operatingDayMinutes,
  previewEmployeeSalaryMorale,
  projectedNextOperatingPostingCents,
  readEmployeeNoticeStatus,
  type EmployeePayQuote,
  type EmployeeState,
  type GameState,
} from "@gamify-surgery/game-domain";
import type { StaffNoticeView, StaffPayOfferView } from "../ui/types";

const context = PROTOTYPE_DOMAIN_CONTEXT;
export const staffOperatingDayMinutes = operatingDayMinutes(context);
const lowCashThresholdCents = context.balanceRelease.emergencyGlp1.lowCashAlertThreshold * 100;

function createCatchUpFundingCheck(state: GameState, hourlyCost?: number): (hourlyIncrease: number) => boolean {
  return hourlyIncrease => {
    if (state.cashCents < lowCashThresholdCents) return false;
    hourlyCost ??= -getOperatingExpensePerFacilityHour(state, context);
    return state.cashCents >= projectedNextOperatingPostingCents(state, context, hourlyCost + hourlyIncrease);
  };
}

function catchUpTarget(employee: EmployeeState, quote: EmployeePayQuote): number | null {
  const notice = employee.resignationNotice;
  if (notice?.[1] === 2) return null;
  if (!notice && !employee.payStrainU && employee.salaryPerExpenseInterval >= quote.expectedHourlyPay) return null;
  return quote.catchUpHourlyPay;
}

/** Recheck the same quote and guard when a player clicks a projected offer. */
export function canApplyStaffCatchUp(state: GameState, employee: EmployeeState, salary: number): boolean {
  return catchUpTarget(employee, getEmployeePayQuote(state, employee, context)) === salary &&
    createCatchUpFundingCheck(state)(salary - employee.salaryPerExpenseInterval);
}

const noPayReview = {};
const restoreWellbeing = { payAdvice: "Praise and completed breaks can help restore wellbeing." };
const restorePay = { payAdvice: "Use + to restore fair pay. Praise and completed breaks can help restore wellbeing." };
const fundPayroll = { payAdvice: "Fund the next payroll before raising pay." };

export function createStaffWelfareProjection(state: GameState, hourlyCost?: number) {
  // Resolve the only room used by the morale selector once for the entire
  // roster, including forecasts. Payroll funding still reads the full clinic.
  const office = state.facilityLevel >= 5 ? state.rooms.find(room => room.roomDefinitionId === "room.founder_office") : undefined;
  const morale = { facilityLevel: state.facilityLevel, rooms: office ? [office] : [] };
  const isFunded = createCatchUpFundingCheck(state, hourlyCost);
  let forecast: GameState | undefined;
  return {
    currentMorale: (employee: EmployeeState) => getEmployeeEffectiveMorale(morale, employee),
    payReview(employee: EmployeeState, quote: EmployeePayQuote): { catchUpOffer?: StaffPayOfferView; payAdvice?: string } {
      if (employee.resignationNotice?.[1] === 2) return noPayReview;
      const salary = catchUpTarget(employee, quote);
      if (salary === null) {
        if (employee.salaryPerExpenseInterval < quote.expectedHourlyPay) return restorePay;
        return employee.resignationNotice || employee.payStrainU ? restoreWellbeing : noPayReview;
      }

      const hourlyIncrease = salary - employee.salaryPerExpenseInterval;
      if (!isFunded(hourlyIncrease)) return fundPayroll;
      forecast ??= { ...state, rooms: morale.rooms };
      return { catchUpOffer: {
        salary,
        operatingDayIncrease: hourlyIncrease * staffOperatingDayMinutes / 60,
        moraleAfter: Math.round(previewEmployeeSalaryMorale(forecast, employee, salary, context)),
      } };
    },
  };
}

export interface ActiveStaffNotice extends StaffNoticeView {
  id: string;
  name: string;
  atTick: number;
}

export const noStaffNotices: readonly ActiveStaffNotice[] = [];

export function projectStaffNotice(
  state: GameState, employee: EmployeeState, expectedHourlyPay: number, morale: number,
): ActiveStaffNotice | undefined {
  const notice = readEmployeeNoticeStatus(state, employee, morale, context);
  if (!notice) return undefined;
  const cause = notice.status === "unpaid_exit" ? "Unpaid payroll"
    : employee.payStrainU || employee.salaryPerExpenseInterval < expectedHourlyPay ? "Pay pressure" : "Wellbeing";
  let badge: string;
  switch (notice.status) {
    case "unhappy":
      badge = notice.shiftsLeft > 0
        ? `Unhappy · ${notice.shiftsLeft} full shift${notice.shiftsLeft === 1 ? "" : "s"} to improve` : "Unhappy";
      break;
    case "protected":
      badge = "Leaving paused · last required coverage";
      break;
    case "paid_exit":
    case "unpaid_exit":
      badge = "Leaving after care";
      break;
    case "recovering":
      badge = "Recovering";
      break;
    case "at_risk":
      badge = "May resign";
      break;
  }
  return { id: employee.id, name: employee.displayName, atTick: notice.atTick, badge, cause };
}

/** Standalone Feed queries also work without a Staff projection. */
export function readActiveStaffNotices(state: GameState): readonly ActiveStaffNotice[] {
  return state.employees.flatMap(employee => {
    if (!employee.resignationNotice) return [];
    const quote = getEmployeePayQuote(state, employee, context);
    const notice = projectStaffNotice(state, employee, quote.expectedHourlyPay, getEmployeeEffectiveMorale(state, employee));
    return notice ? [notice] : [];
  });
}
