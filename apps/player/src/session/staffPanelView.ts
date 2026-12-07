import { EMPLOYEE_TRAINING_SESSION_MINUTES } from "@gamify-surgery/balance-config";
import {
  PROTOTYPE_DOMAIN_CONTEXT,
  getEmployeePayQuote,
  getRoomDefinition,
  getRoomStaffCapacity,
  staffStillEligibleEntries,
  type EmployeePayQuote,
  type EmployeeState,
  type GameState,
} from "@gamify-surgery/game-domain";
import { missingHireRoomMessage } from "../ui/roomAccessFeedback";
import type { StaffHireOptionView, StaffMemberView, StaffRoleGroupView } from "../ui/types";
import { describeFacilityCharacter } from "./characterActivityPresentation";
import { createEmployeeTrainingView } from "./employeeTrainingViewModels";
import { createExecutiveManagementView } from "./executiveViewModels";
import { createRoleAverageAfterTrainingLabel, createRoleTrainingSummary, executiveHiringFundingLabel } from "./managementViewModels";
import type { ClinicFeedFacility } from "./clinicFeedInputs";
import { createStaffWelfareProjection, noStaffNotices, projectStaffNotice, staffOperatingDayMinutes,
  type ActiveStaffNotice } from "./staffWelfareView";
import { projectViewRows, sameViewValue } from "./viewSectionValues";

const roleDefinitions = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility.staffRoleDefinitions;
type Role = (typeof roleDefinitions)[number];
interface Capacity {
  capacity: number;
  builtRoomCount: number;
  missingHome: string | null;
  unmetRequirements: string | undefined;
}
type TrainingInputs = readonly (boolean | string | number | null | undefined)[];

export interface StaffPanelReuse {
  capacity?: { layout: ClinicFeedFacility["rooms"]; byRole: Map<string, Capacity> };
  training?: { facility: ClinicFeedFacility; level: number; byEmployee: Map<string, TrainingInputs> };
  staffOptions?: StaffHireOptionView[];
  staffRoles?: StaffRoleGroupView[];
}

interface PayQuoteInputs {
  shift: number;
  hiredAt: number;
  training: number;
  high: number;
  quote: EmployeePayQuote;
}

const quoteInputs = new WeakMap<StaffMemberView, PayQuoteInputs>();

function capacitiesFor(layout: ClinicFeedFacility["rooms"], cache: StaffPanelReuse): Map<string, Capacity> {
  const old = cache.capacity;
  // The domain capacity calculation reads ordered room identities and types.
  // Operational access and the roster are separate eligibility inputs below.
  if (old && (old.layout === layout || old.layout.length === layout.length && layout.every((room, index) =>
    room.id === old.layout[index]!.id && room.definitionId === old.layout[index]!.definitionId))) {
    old.layout = layout;
    return old.byRole;
  }
  const byRole = new Map<string, Capacity>();
  cache.capacity = { layout, byRole };
  return byRole;
}

function roleCapacity(state: GameState, role: Role, placed: ReadonlySet<string>): Capacity {
  const { capacity, builtRoomCount } = getRoomStaffCapacity(state, role.id);
  const missing = role.requiredRoomDefinitionIds.filter(id => !placed.has(id));
  const alternatives = role.requiredAnyRoomDefinitionIds;
  const requirementsMet = missing.length === 0 && (!alternatives.length || alternatives.some(id => placed.has(id)));
  const names = (ids: readonly string[]) => ids.map(id => getRoomDefinition(id)?.displayName ?? id).join(", ");
  return {
    capacity, builtRoomCount,
    missingHome: capacity === 0 ? missingHireRoomMessage(state, role.id) : null,
    unmetRequirements: requirementsMet ? undefined : `Requires ${names(missing)}${alternatives.length
      ? `${role.requiredRoomDefinitionIds.length ? " and " : ""}one of: ${names(alternatives)}` : ""}.`,
  };
}

function trainingInputs(employee: EmployeeState, cash: number, cost: number | null | undefined, hasTrainingRoom: boolean): TrainingInputs {
  const session = employee.training;
  if (session) return [employee.trainingLevel, session.stage, session.targetLevel, session.paidAmount, session.remainingMinutes,
    session.roomInstanceId, session.roomUpgradeWork?.durationMinutes ?? EMPLOYEE_TRAINING_SESSION_MINUTES];
  const funded = cost == null || cash >= cost;
  const leaving = Boolean(employee.resignationNotice?.[1]);
  const needsRoute = hasTrainingRoom && funded && !leaving && employee.trainingLevel < 5;
  return [employee.trainingLevel, null, leaving, funded, needsRoute ? employee.location.x : null, needsRoute ? employee.location.y : null];
}

function employeeTraining(
  state: GameState, employee: EmployeeState, hasTrainingRoom: boolean,
  old: StaffMemberView | undefined, inputs: Map<string, TrainingInputs> | undefined,
) {
  const prior = old?.training;
  const key = inputs?.get(employee.id);
  if (prior && key && sameViewValue(key, trainingInputs(employee, state.cash, prior.cost, hasTrainingRoom))) return prior;
  const training = createEmployeeTrainingView(state, employee.id);
  if (inputs) {
    inputs.set(employee.id, trainingInputs(employee, state.cash, training.cost, hasTrainingRoom));
  }
  return prior && sameViewValue(prior, training) ? prior : training;
}

function roleGuidance(state: GameState, role: Role, capacity: Capacity, imagingRooms: string, glp1Payment: number) {
  switch (role.id) {
    case "staff.executive":
      return `One Executive per facility, automatically assigned to its Executive Office desk. $600 hire; $45/hr default ($35–$65, $2 steps). Four mild daily effects: morale, comfort, preparation and suppliers. ${executiveHiringFundingLabel(state)}`;
    case "staff.periop_nurse":
      return "Each Peri-op/Recovery Room has two peri-op nurse positions.";
    case "staff.radiologist":
      return "Each Reading Room has four radiologist positions. Each operational radiologist has a separate queue and reads one study at a time.";
    case "staff.glp1_np":
      return `Each GLP-1 Telehealth Suite has two NP positions. Each staffed NP earns $${glp1Payment.toLocaleString("en-US", { maximumFractionDigits: 2 })} per facility hour.`;
    case "staff.app":
      return `One APP post per Examination, Minor-Procedure, Pediatric Examination or Wound/Ostomy Room. Each hire needs an unused approved APP look (${staffStillEligibleEntries("staff.app").length} total); room upgrades add no posts. Assign an APP to an exam or wound/ostomy home for scheduled visits. Children stay with a parent. APP visits earn money, no Clinical XP or FSRS practice.`;
    case "staff.imaging_technician":
      return `Each ${imagingRooms} Room adds one shared imaging technician position.`;
    default:
      return capacity.builtRoomCount > 0
        ? `Each compatible room adds capacity; ${capacity.capacity} position${capacity.capacity === 1 ? "" : "s"} available.` : undefined;
  }
}

export function projectStaffPanel(
  state: GameState,
  placedRoomDefinitionIds: ReadonlySet<string>,
  hasGlp1StaffingSlot: boolean,
  glp1Payment: number,
  cache?: StaffPanelReuse,
  facility?: ClinicFeedFacility,
  hourlyOperatingCost?: number,
): { staffOptions: StaffHireOptionView[]; staffRoles: StaffRoleGroupView[]; welfareNotices: readonly ActiveStaffNotice[] } {
  const roles = roleDefinitions.filter(role => role.unlockFacilityLevel <= state.facilityLevel);
  const roster = new Map<string, EmployeeState[]>();
  const usedStills = new Set<string | undefined>();
  for (const employee of state.employees) {
    const members = roster.get(employee.staffRoleDefinitionId);
    if (members) members.push(employee);
    else roster.set(employee.staffRoleDefinitionId, [employee]);
    usedStills.add(employee.appearance.stillId);
  }
  for (const employee of state.departingEmployees ?? []) usedStills.add(employee.appearance.stillId);
  const capacities = cache && facility && capacitiesFor(facility.rooms, cache);
  if (cache && facility && (cache.training?.facility !== facility || cache.training.level !== state.facilityLevel)) {
    cache.training = { facility, level: state.facilityLevel, byEmployee: new Map() };
  }
  const imagingRooms = state.facilityLevel >= 4 ? "Ultrasound, X-ray, CT or MRI" : "Ultrasound, X-ray, or CT";
  const hasTrainingRoom = placedRoomDefinitionIds.has("room.training");
  const payShift = Math.floor(state.facilityTick / staffOperatingDayMinutes);
  const welfare = createStaffWelfareProjection(state, hourlyOperatingCost);
  let welfareNotices: ActiveStaffNotice[] | undefined;
  // Both lists use these same counts, room requirements and purchase quotes.
  const hiring = roles.map(role => {
    const employees = roster.get(role.id) ?? [];
    let capacity = capacities?.get(role.id);
    if (!capacity) {
      capacity = roleCapacity(state, role, placedRoomDefinitionIds);
      capacities?.set(role.id, capacity);
    }
    const atMaximum = employees.length >= capacity.capacity;
    const needsUnusedLook = role.id === "staff.app" || role.id === "staff.executive" ||
      (role.id === "staff.or_nurse" && !atMaximum);
    const lacksArt = needsUnusedLook &&
      !staffStillEligibleEntries(role.id).some(entry => !usedStills.has(entry.stillId));
    const lacksGlp1Slot = role.id === "staff.glp1_np" && !hasGlp1StaffingSlot;
    const affordable = state.cash >= role.hiringCost;
    const canHire = !atMaximum && !capacity.unmetRequirements && !lacksArt && !lacksGlp1Slot && affordable;
    const blockedReason = lacksArt
      ? role.id === "staff.app" ? "All approved APP looks are in use; additional APP art is needed."
        : `All approved ${role.displayName} looks are in use, including departing staff.`
      : capacity.capacity === 0
        ? role.id === "staff.radiologist" ? "Build a Reading Room to add four radiologist positions."
          : role.id === "staff.imaging_technician" ? `Build an ${imagingRooms} Room to add imaging technician capacity.`
          : capacity.missingHome ?? "Build a compatible room to add hiring capacity."
        : atMaximum ? `Maximum ${capacity.capacity} hired for the rooms you have built.`
        : capacity.unmetRequirements ?? (
          lacksGlp1Slot ? "Requires an available slot in a reachable GLP-1 Telehealth Suite (maximum 2 NPs per suite)."
            : !affordable ? `Need $${(role.hiringCost - state.cash).toLocaleString()} more.` : undefined);
    return { role, employees, capacity, canHire, blockedReason };
  });

  const staffOptions = projectViewRows(cache?.staffOptions, hiring.length, (index, old) => {
    const { role, employees, capacity, canHire, blockedReason } = hiring[index]!;
    const oldRole = cache?.staffRoles?.[index];
    if (old?.id === role.id && oldRole?.id === role.id && oldRole.currentCount === employees.length &&
      oldRole.maximumCount === capacity.capacity && old.enabled === canHire && old.blockedReason === blockedReason) return old;
    return {
      id: role.id, displayName: `${role.displayName} ${employees.length}/${capacity.capacity}`, costLabel: `$${role.hiringCost.toLocaleString()} hire`,
      salaryLabel: `$${role.salaryPerExpenseInterval.toLocaleString()} salary / hr`,
      hired: employees.length > 0, enabled: canHire, blockedReason,
    };
  });

  const staffRoles = projectViewRows(cache?.staffRoles, hiring.length, (index, old) => {
    const { role, employees, capacity, canHire, blockedReason } = hiring[index]!;
    if (old?.id !== role.id) old = undefined;
    const sameTeamLevels = old?.employees.length === employees.length && employees.every((employee, position) =>
      old.employees[position]?.training?.level === employee.trainingLevel);
    const staff = projectViewRows(old?.employees, employees.length, (position, prior) => {
      const employee = employees[position]!;
      if (prior?.id !== employee.id) prior = undefined;
      const activityLabel = describeFacilityCharacter(state, { kind: "staff", id: employee.id })?.activity;
      const moralePercent = welfare.currentMorale(employee);
      const high = employee.payHighWater ?? employee.salaryPerExpenseInterval;
      const priorInputs = prior && quoteInputs.get(prior);
      const wage = priorInputs?.shift === payShift && priorInputs.hiredAt === employee.hiredAtFacilityTick &&
        priorInputs.training === employee.trainingLevel && priorInputs.high === high
        ? priorInputs : { shift: payShift, hiredAt: employee.hiredAtFacilityTick, training: employee.trainingLevel,
          high, quote: getEmployeePayQuote(state, employee, PROTOTYPE_DOMAIN_CONTEXT) };
      const { expectedHourlyPay } = wage.quote;
      const pay = welfare.payReview(employee, wage.quote);
      const activeNotice = employee.resignationNotice && projectStaffNotice(state, employee, expectedHourlyPay, moralePercent);
      const welfareNotice = activeNotice ? { badge: activeNotice.badge, cause: activeNotice.cause } : undefined;
      if (activeNotice) (welfareNotices ??= []).push(activeNotice);
      const training = employeeTraining(state, employee, hasTrainingRoom, prior, cache?.training?.byEmployee);
      const trainingTeamAverageAfterLabel = !hasTrainingRoom ? undefined
        : prior && old?.trainingSummary !== undefined && sameTeamLevels && prior.training?.nextLevel === training.nextLevel
          ? prior.trainingTeamAverageAfterLabel
          : createRoleAverageAfterTrainingLabel(state, role.id, employees, employee.id);
      const executiveManagement = role.id === "staff.executive" ? createExecutiveManagementView(state, employee) : undefined;
      if (prior && prior.displayName === employee.displayName && prior.salaryPerHour === employee.salaryPerExpenseInterval &&
        prior.activityLabel === activityLabel && prior.moralePercent === moralePercent && prior.training === training &&
        prior.expectedHourlyPay === expectedHourlyPay && prior.payAdvice === pay.payAdvice &&
        sameViewValue(prior.welfareNotice, welfareNotice) && sameViewValue(prior.catchUpOffer, pay.catchUpOffer) &&
        prior.trainingTeamAverageAfterLabel === trainingTeamAverageAfterLabel && sameViewValue(prior.avatar, employee.appearance) &&
        sameViewValue(prior.executiveManagement, executiveManagement)) {
        if (wage !== priorInputs) quoteInputs.set(prior, wage);
        return prior;
      }
      const row: StaffMemberView = {
        ...(role.id === "staff.executive" ? { executiveManagement } : {}),
        ...pay, expectedHourlyPay, ...(welfareNotice ? { welfareNotice } : {}),
        id: employee.id, displayName: employee.displayName, roleDisplayName: role.displayName, activityLabel,
        salaryLabel: `$${employee.salaryPerExpenseInterval.toLocaleString()}/hr`,
        moraleLabel: `${Math.round(moralePercent)}%`, moralePercent, avatar: employee.appearance, training,
        salaryPerHour: employee.salaryPerExpenseInterval, trainingTeamAverageAfterLabel,
        canDecreaseSalary: employee.salaryPerExpenseInterval > role.minimumSalaryPerExpenseInterval,
        canIncreaseSalary: employee.salaryPerExpenseInterval < role.maximumSalaryPerExpenseInterval,
      };
      if (cache) quoteInputs.set(row, wage);
      return row;
    });
    const staffingGuidance = roleGuidance(state, role, capacity, imagingRooms, glp1Payment);
    const trainingSummary = sameTeamLevels && old?.trainingSummary && hasTrainingRoom
      ? old.trainingSummary : createRoleTrainingSummary(state, role.id, employees);
    if (old && old.maximumCount === capacity.capacity && old.employees === staff &&
      old.staffingGuidance === staffingGuidance && old.trainingSummary === trainingSummary &&
      old.canHire === canHire && old.blockedReason === blockedReason) return old;
    return {
      id: role.id, displayName: role.displayName, currentCount: staff.length, maximumCount: capacity.capacity,
      hiringCostLabel: `$${role.hiringCost.toLocaleString()}`,
      ...(role.id === "staff.executive" ? { defaultSalaryLabel: `$${role.salaryPerExpenseInterval}/hr default` } : {}),
      employees: staff, staffingGuidance, canHire, blockedReason, trainingSummary,
    };
  });
  if (cache) {
    cache.staffOptions = staffOptions;
    cache.staffRoles = staffRoles;
  }
  return { staffOptions, staffRoles, welfareNotices: welfareNotices ?? noStaffNotices };
}
