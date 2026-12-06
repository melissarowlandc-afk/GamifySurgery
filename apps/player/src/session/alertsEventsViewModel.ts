import { GUIDANCE_TIP_POLICY, getRoomUpgradePerPurchaseLabel, getServiceIncomeLine } from "@gamify-surgery/balance-config";
import {
  PROTOTYPE_DOMAIN_CONTEXT,
  employeeDepartureRiskIsActive,
  getAvailableEmployeeHomeRoom,
  getDiagnosticOrderPlans,
  getEmergencyGlp1Status,
  getFacilityProgressionStatus,
  guidanceTopicsForTip,
  getNextRoomUpgradeCost,
  getRoomDefinition,
  getRoomStaffCapacity,
  getStaffRoleDefinition,
  isEmployeeAssignedToOperationalRoom,
  isRoomOperationalForFacilityWork,
  hasAutoTrashCoverage,
  hasAutoWaterCoverage,
  operatingDayMinutes,
  patientDepartureRiskIsActive,
  projectedNextOperatingPostingCents,
  upcomingOperatingPostingIsUnderfunded,
  evaluateGuidanceTipCandidates,
  guidanceOwnsCondition,
  guidanceDeliveryUnlocked,
  staffStillEligibleEntries,
  type DiagnosticResourceRequirement,
  type GameState,
} from "@gamify-surgery/game-domain";
import type { ClinicAlertAction, MessageBoardItemView, NeedsYouItemView } from "../ui/types";
import { createMessageBoardView } from "./alertViewModels";
import { facilityTimeLabel } from "./managementViewModels";
import { LEVEL_FIVE_INSPECTION_UNLOCK_EVENT_ID, LEVEL_FIVE_INSPECTION_UNLOCK_TIP } from "@gamify-surgery/balance-config";
import { canRecommendAdvertising, getClinicAlertActionProblem, hasInstalledTelehealthCoverage } from "./clinicAlertActions";
import { ambientSpeaker, clinicFeedSpeaker, problemOnlyActionCopy, supersededConditionOccurrenceIds } from "./clinicFeedPresentation";
import { readClinicBoardInputs, readClinicFeedFacility, readClinicFeedSources, type ClinicFeedFacility, type ClinicFeedSources } from "./clinicFeedInputs";
import { readActiveStaffNotices, type ActiveStaffNotice } from "./staffWelfareView";
import { sameViewValue } from "./viewSectionValues";
export { hasInstalledTelehealthCoverage } from "./clinicAlertActions";

export const clinicMoney = (amount: number) => `$${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function buildRemedy(state: GameState, definitionId: string) {
  const requested = getRoomDefinition(definitionId);
  const missingDependency = requested?.requiredRoomDefinitionIds.find((id) => !state.rooms.some((room) => room.roomDefinitionId === id));
  const definition = getRoomDefinition(missingDependency ?? definitionId);
  if (!definition) return null;
  const action: ClinicAlertAction = { kind: "place_room", definitionId: definition.id, expectedCost: definition.constructionCost };
  if (getClinicAlertActionProblem(state, action)) return null;
  return {
    action,
    actionLabel: `Place ${definition.displayName} · ${clinicMoney(definition.constructionCost)} (+${clinicMoney(definition.upkeepPerExpenseInterval)}/hour)`,
    targetType: "build_mode" as const,
    targetId: definition.id,
  };
}

function hireRemedy(state: GameState, roleId: string) {
  const definition = getStaffRoleDefinition(roleId);
  const home = getAvailableEmployeeHomeRoom(state, roleId);
  if (!definition || definition.unlockFacilityLevel > state.facilityLevel ||
    state.cash < definition.hiringCost || !home || !isRoomOperationalForFacilityWork(state, home.id) ||
    state.employees.filter((employee) => employee.staffRoleDefinitionId === roleId).length >= getRoomStaffCapacity(state, roleId).capacity) return null;
  const action: ClinicAlertAction = { kind: "hire_staff", roleId, expectedCost: definition.hiringCost, requiresMissingCoverage: true };
  if (getClinicAlertActionProblem(state, action)) return null;
  return {
    action,
    actionLabel: `Hire ${definition.displayName} · ${clinicMoney(definition.hiringCost)} (+${clinicMoney(definition.salaryPerExpenseInterval)}/hour)`,
    targetType: "staff_role" as const,
    targetId: roleId,
    pin: { kind: "room" as const, id: home.id },
  };
}

function accessRemedy(state: GameState, roomId: string) {
  const room = state.rooms.find((candidate) => candidate.id === roomId);
  if (!room || room.maintenance?.status === "out_of_service" ||
    state.employees.some((employee) => employee.facilityTask?.kind === "repair_room" && employee.facilityTask.targetId === roomId)) return null;
  return {
    action: { kind: "restore_access", roomId } as ClinicAlertAction,
    actionLabel: `Fix ${getRoomDefinition(room.roomDefinitionId)?.displayName ?? "room"} access`,
    targetType: "room" as const,
    targetId: roomId,
    pin: { kind: "room" as const, id: roomId },
  };
}

/** Missing installed capacity, never an ordinary busy-resource queue. */
function missingResourceRemedy(state: GameState, requirement: DiagnosticResourceRequirement) {
  const rooms = state.rooms.filter((room) => room.roomDefinitionId === requirement.roomDefinitionId);
  const operational = rooms.filter((room) => isRoomOperationalForFacilityWork(state, room.id));
  if (operational.length === 0) {
    if (rooms.length > 0) {
      const room = rooms[0]!;
      if (room.maintenance?.status === "out_of_service") {
        if (state.employees.some((employee) => employee.facilityTask?.kind === "repair_room" && employee.facilityTask.targetId === room.id)) return null;
        if (state.employees.some((employee) => employee.staffRoleDefinitionId === "staff.repair_person" && isEmployeeAssignedToOperationalRoom(state, employee.id))) return null;
        return state.rooms.some((candidate) => candidate.roomDefinitionId === "room.maintenance_workshop")
          ? hireRemedy(state, "staff.repair_person") : buildRemedy(state, "room.maintenance_workshop");
      }
      return accessRemedy(state, room.id);
    }
    return buildRemedy(state, requirement.roomDefinitionId);
  }
  const installedRole = (roleId: string) => state.employees.some((employee) =>
    employee.staffRoleDefinitionId === roleId && isEmployeeAssignedToOperationalRoom(state, employee.id) &&
    (!["staff.radiologist", "staff.phlebotomist", "staff.laboratory_technician"].includes(roleId) ||
      operational.some((room) => room.id === employee.homeRoomInstanceId)),
  );
  const missingRole = requirement.staffRoleDefinitionIds.find((roleId) => !installedRole(roleId)) ??
    (!requirement.founderEligible && requirement.providerRoleDefinitionIds.length > 0 &&
      !requirement.providerRoleDefinitionIds.some(installedRole) ? requirement.providerRoleDefinitionIds[0] : undefined);
  if (!missingRole) return null;
  const existing = state.employees.find((employee) => employee.staffRoleDefinitionId === missingRole &&
    employee.homeRoomInstanceId && !isEmployeeAssignedToOperationalRoom(state, employee.id));
  return existing?.homeRoomInstanceId ? accessRemedy(state, existing.homeRoomInstanceId) : hireRemedy(state, missingRole);
}

function physicallyPresent(state: GameState, point: { x: number; y: number } | null | undefined) {
  return Boolean(point && state.rooms.some((room) => {
    const definition = getRoomDefinition(room.roomDefinitionId);
    if (!definition) return false;
    const turned = room.orientation === 90 || room.orientation === 270;
    const width = turned ? definition.height : definition.width;
    const height = turned ? definition.width : definition.height;
    return point.x >= room.x && point.x < room.x + width && point.y >= room.y && point.y < room.y + height;
  }));
}

type ResourceRemedy = NonNullable<ReturnType<typeof missingResourceRemedy>>;

interface PatientNeed {
  actorId: string;
  kind: "patient" | "resource";
  titleName: string;
  walkingOut: boolean;
  sortKey: number;
  block?: { actorName: string; roomDefinitionId: string; remedy: ResourceRemedy; visitor: boolean };
}

interface PayrollNeed {
  shortfall: number;
  atRiskNames: string[];
  onset: number;
  postingTick: number;
  minutesLeft: number;
  action: ClinicAlertAction;
  emergencyPayment: number;
}

interface NeedsYouInputs {
  patients: PatientNeed[];
  payroll: PayrollNeed | null;
}

/** Collect the actionable blockers before formatting, in display order. Moving
 * actors and changing risk margins have no effect until a blocker or its order changes. */
function readNeedsYouInputs(state: GameState, posting = state.employees.length ? projectedNextOperatingPostingCents(state, PROTOTYPE_DOMAIN_CONTEXT) : 0): NeedsYouInputs {
  const patientCards = new Map<string, PatientNeed>();
  const patientRisk = new Map<string, { difference: number; idleFrom: number }>();
  for (const encounter of Object.values(state.encounters)) {
    if (!patientDepartureRiskIsActive(state, encounter)) continue;
    patientCards.set(encounter.id, {
      actorId: encounter.id, kind: "patient", titleName: encounter.patientDisplayName, walkingOut: true,
      sortKey: encounter.departureRiskWarningAtTick ?? encounter.idleWaitingSinceTick ?? encounter.waiting.arrivedAtTick,
    });
    patientRisk.set(encounter.id, { difference: encounter.patientSatisfaction - encounter.walkoutThreshold,
      idleFrom: encounter.idleWaitingSinceTick ?? encounter.waiting.arrivedAtTick });
  }
  const addHardBlock = (actorId: string, actorName: string, onset: number, roomDefinitionId: string, remedy: ResourceRemedy, visitor = false) => {
    const existing = patientCards.get(actorId);
    patientCards.set(actorId, {
      actorId, kind: existing ? "patient" : "resource",
      titleName: existing?.titleName ?? actorName, walkingOut: existing?.walkingOut ?? false,
      sortKey: existing?.sortKey ?? onset,
      block: { actorName, roomDefinitionId, remedy, visitor },
    });
  };
  for (const plan of getDiagnosticOrderPlans(state)) {
    const encounter = state.encounters[plan.encounterId];
    if (!encounter || encounter.resolutionReason !== null || plan.execution !== "supported" ||
      encounter.checkInStatus !== "checked_in" || !physicallyPresent(state, encounter.patientLocation) ||
      (encounter.patientMovement && encounter.patientMovement.kind !== "idle_within_room")) continue;
    for (const phase of plan.phases) {
      if (phase.mode !== "local" || !phase.requirement || phase.status !== "queued" && phase.status !== "pending" ||
        phase.forecast.readyAtTick > state.facilityTick ||
        !phase.dependsOn.every(id => plan.phases.find(dependency => dependency.id === id)?.status === "completed")) continue;
      const remedy = missingResourceRemedy(state, phase.requirement);
      if (!remedy) continue;
      addHardBlock(encounter.id, encounter.patientDisplayName, phase.forecast.readyAtTick, phase.requirement.roomDefinitionId, remedy);
      break;
    }
  }
  for (const operation of state.serviceOperations) {
    if (!["waiting_for_resources", "waiting_for_next_phase"].includes(operation.status) ||
      operation.actorKind === "remote" || !physicallyPresent(state, operation.location) ||
      operation.pathIndex < operation.path.length - 1 ||
      (operation.nextPhaseReadyAtFacilityTick != null && operation.nextPhaseReadyAtFacilityTick > state.facilityTick)) continue;
    const phases = operation.frozenOperationPhases ?? getServiceIncomeLine(operation.incomeLineId)?.operation?.phases ?? [];
    const phase = phases[operation.phaseIndex + (operation.status === "waiting_for_next_phase" ? 1 : 0)];
    if (!phase?.roomDefinitionId) continue;
    const remedy = missingResourceRemedy(state, { roomDefinitionId: phase.roomDefinitionId,
      staffRoleDefinitionIds: [...phase.staffRoleDefinitionIds], providerRoleDefinitionIds: [...(phase.providerRoleDefinitionIds ?? [])],
      founderEligible: phase.founderEligible === true, stationKind: null });
    if (remedy) addHardBlock(operation.actorId, operation.displayName,
      operation.nextPhaseReadyAtFacilityTick ?? operation.createdAtFacilityTick, phase.roomDefinitionId, remedy, operation.actorKind === "visitor");
  }
  let payroll: PayrollNeed | null = null;
  if (posting > 0 && state.cashCents < posting) {
    const emergency = getEmergencyGlp1Status(state);
    const action: ClinicAlertAction | null = emergency.eligible && !hasInstalledTelehealthCoverage(state)
      ? { kind: "emergency_consult" }
      : state.advertisingLevel > 0 ? { kind: "set_advertising", level: state.advertisingLevel - 1, fromLevel: state.advertisingLevel } : null;
    if (action) {
      const atRisk = state.employees.filter((employee) => employeeDepartureRiskIsActive(state, employee, PROTOTYPE_DOMAIN_CONTEXT));
      const shortfall = (posting - state.cashCents) / 100;
      const interval = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.economy.postingIntervalMinutes;
      const onset = state.events.find((event) => event.type === "staff_departure_risk")?.facilityTick ?? Math.max(0, state.nextFinancialPostingTick - interval);
      payroll = { shortfall, atRiskNames: atRisk.map(employee => employee.displayName), onset, action,
        postingTick: state.nextFinancialPostingTick, minutesLeft: Math.max(0, state.nextFinancialPostingTick - state.facilityTick),
        emergencyPayment: emergency.payment };
    }
  }
  const rank = (card: PatientNeed) => card.kind === "patient" ? 0 : 1;
  const risk = (card: PatientNeed) => patientRisk.get(card.block?.visitor ? card.block.remedy.targetId ?? "" : card.actorId);
  const patients = [...patientCards.values()].sort((left, right) => rank(left) - rank(right) ||
    (left.kind === "patient" && right.kind === "patient" ?
      (risk(left)?.difference ?? Infinity) - (risk(right)?.difference ?? Infinity) ||
      (risk(left)?.idleFrom ?? Infinity) - (risk(right)?.idleFrom ?? Infinity) : 0) ||
    left.sortKey - right.sortKey || `need.patient.${left.actorId}`.localeCompare(`need.patient.${right.actorId}`));
  return { patients, payroll };
}

export function createNeedsYouView(state: GameState, inputs?: NeedsYouInputs): NeedsYouItemView[] {
  const { patients, payroll } = inputs ?? readNeedsYouInputs(state);
  const cards: NeedsYouItemView[] = [];
  for (const patient of patients) {
    const { actorId, block } = patient;
    cards.push({
      id: `need.patient.${actorId}`, kind: patient.kind,
      title: `${patient.titleName}${patient.walkingOut ? " may walk out" : " is blocked"}`,
      why: block ? `${block.actorName} needs ${getRoomDefinition(block.roomDefinitionId)?.displayName ?? "a resource"} coverage or access.`
        : "Their satisfaction is close to their departure threshold.",
      sortKey: patient.sortKey,
      ...(block ? block.remedy : { action: { kind: "open_chart" as const, encounterId: actorId }, actionLabel: "Open chart",
        targetType: "patient" as const, targetId: actorId }),
      pin: { kind: block?.visitor ? "service_visitor" : "patient", id: actorId },
      timeLabel: facilityTimeLabel(state, patient.sortKey),
    });
  }
  if (payroll) {
    const interval = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.economy.postingIntervalMinutes;
    const index = cards.findIndex(card => card.kind === "resource");
    cards.splice(index < 0 ? cards.length : index, 0, {
      id: "need.finance.payroll", kind: "payroll", title: "Next payroll is underfunded",
      why: `${clinicMoney(payroll.shortfall)} is missing.${payroll.atRiskNames.length ? ` ${payroll.atRiskNames.join(", ")} could quit.` : " Staff morale is at risk."}`,
      sortKey: payroll.onset, timeLabel: facilityTimeLabel(state, payroll.onset), action: payroll.action,
      actionLabel: payroll.action.kind === "emergency_consult" ? `Emergency consult · +${clinicMoney(payroll.emergencyPayment)}` : "Lower advertising one step",
      targetType: "money",
      deadline: { minutesLeft: payroll.minutesLeft, windowMinutes: interval, label: `Posting ${facilityTimeLabel(state, payroll.postingTick)}` },
    });
  }
  return cards;
}

type TipQuote = {
  receiptId: string;
  action: NonNullable<ReturnType<typeof evaluateGuidanceTipCandidates>[number]["action"]>;
  actionLabel: string | undefined;
};

function readTipQuotes(state: GameState): TipQuote[] {
  const history = state.alertHumor.guidanceTips?.history;
  if (!history?.length) return [];
  const latestTipIds = new Map(history.map(receipt => [`${receipt.tipId}|${receipt.targetKey}`, receipt.id]));
  const candidates = new Map(evaluateGuidanceTipCandidates(state).map(tip => [`${tip.id}|${tip.targetKey}`, tip]));
  return history.flatMap(receipt => {
    const key = `${receipt.tipId}|${receipt.targetKey}`;
    const candidate = latestTipIds.get(key) === receipt.id ? candidates.get(key) : undefined;
    return candidate?.action && receipt.tipId !== "tip.staff.salary"
      ? [{ receiptId: receipt.id, action: candidate.action, actionLabel: candidate.actionLabel }] : [];
  });
}

/** The APP hiring receipt has a single producer with static setup, funding
 * and recent-fix inputs. Use the domain evaluator for mixed/live care tips. */
function appHiringTipInputs(state: GameState, sources: ClinicFeedSources, posting: number) {
  if (!sources.tips.length || sources.tips.some(receipt => receipt.tipId !== "tip.app.hire")) return undefined;
  if (state.facilityLevel !== 4 || state.employees.some(employee => employee.staffRoleDefinitionId === "staff.app")) return [];
  const role = getStaffRoleDefinition("staff.app")!;
  const remaining = state.cashCents - Math.round(role.hiringCost * 100);
  const funded = state.cash >= role.hiringCost &&
    remaining >= PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.emergencyGlp1.lowCashAlertThreshold * 100 && remaining >= posting;
  const looks = staffStillEligibleEntries(role.id).some(entry => !state.employees.some(employee =>
    employee.appearance.stillId === entry.stillId) && !(state.departingEmployees ?? []).some(employee =>
    employee.appearance.stillId === entry.stillId));
  // As long as the events match, the number still inside the recent-fix
  // window changes exactly when any possible home crosses its time boundary.
  const recentFixes = sources.events.filter(event => (event.type === "room_placed" || event.type === "room_moved" ||
    event.type === "door_placed") && state.facilityTick - event.facilityTick < GUIDANCE_TIP_POLICY.recentFixMinutes).length;
  return [funded, looks, recentFixes];
}

interface FeedCheck {
  read: (state: GameState, target: string) => unknown;
  target: string;
  value: unknown;
}

interface FeedRead {
  tipQuotes: TipQuote[];
  checks: FeedCheck[];
  usesWallClock: boolean;
}

interface FeedClock {
  histories: GameState["learningHistories"];
  sampledAt: number;
  nextDueAt: number;
}

function readFeedClock(state: GameState): FeedClock {
  const sampledAt = Date.now();
  let nextDueAt = Infinity;
  for (const history of Object.values(state.learningHistories)) {
    const due = history.card.dueAtMs;
    if (due > sampledAt && due < nextDueAt) nextDueAt = due;
  }
  return { histories: state.learningHistories, sampledAt, nextDueAt };
}

export function clinicFeedClockHasChanged(cache: ClinicAlertReuse): boolean {
  const clock = cache.messages?.clock;
  if (!clock) return false;
  const now = Date.now();
  return now < clock.sampledAt || now >= clock.nextDueAt;
}

const balance = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease;
const waterIsLow = (state: GameState) => state.environment.waterCoolerFillPercent <= balance.environment.waterCoolerLowThreshold;
const evsRemedy = (state: GameState) => state.rooms.some(room => room.roomDefinitionId === "room.evs_closet")
  ? hireRemedy(state, "staff.evs_worker") : buildRemedy(state, "room.evs_closet");
const waterOffer = (state: GameState) => hasAutoWaterCoverage(state) ? "covered"
  : !waterIsLow(state) ? "refilled" : getClinicAlertActionProblem(state, { kind: "refill_water" }) ? "blocked" : "available";

function litterOffer(state: GameState, targetId?: string) {
  const litterId = targetId ?? state.environment.litterItems[0]?.id;
  if (!litterId || hasAutoTrashCoverage(state, litterId) ||
    state.environment.founderActivity?.kind === "collect_litter" && state.environment.founderActivity.targetId === litterId) return null;
  const action = { kind: "collect_litter", litterId } as const;
  return { action, available: !getClinicAlertActionProblem(state, action) };
}
const defaultLitterOffer = (state: GameState) => litterOffer(state);

function advertisingOffer(state: GameState) {
  if (!canRecommendAdvertising(state)) return null;
  const action = { kind: "set_advertising", level: state.advertisingLevel + 1, fromLevel: state.advertisingLevel } as const;
  return { action, available: !getClinicAlertActionProblem(state, action) };
}

function upgradeOffer(state: GameState, roomId: string) {
  const cost = getNextRoomUpgradeCost(state, roomId);
  const action = { kind: "upgrade_room", roomId, expectedCost: cost ?? undefined } as const;
  return cost !== null && state.cash - cost >= balance.emergencyGlp1.lowCashAlertThreshold &&
    !upcomingOperatingPostingIsUnderfunded(state, PROTOTYPE_DOMAIN_CONTEXT) && !getClinicAlertActionProblem(state, action)
    ? { action, cost } : null;
}

function xrayRemedy(state: GameState) {
  return missingResourceRemedy(state, { roomDefinitionId: "room.xray", staffRoleDefinitionIds: ["staff.imaging_technician"],
    providerRoleDefinitionIds: [], founderEligible: false, stationKind: null });
}

function emergencyOffer(state: GameState) {
  return [!getClinicAlertActionProblem(state, { kind: "emergency_consult" }), state.cash <= 0 ? "zero" :
    state.cash < balance.emergencyGlp1.lowCashAlertThreshold ? "low" : "funded"] as const;
}

function buildOrAccessRemedy(state: GameState, definitionId: string) {
  const existing = state.rooms.find(room => room.roomDefinitionId === definitionId);
  return existing ? (!isRoomOperationalForFacilityWork(state, existing.id) ? accessRemedy(state, existing.id) : null) : buildRemedy(state, definitionId);
}

function canOpenPatient(state: GameState, encounterId: string) {
  return !getClinicAlertActionProblem(state, { kind: "open_chart", encounterId });
}

/** Feed projection is distinct from admission. Active staff notices come from the roster. */
export function createClinicFeedView(
  state: GameState,
  projectedNeeds?: NeedsYouItemView[],
  input?: FeedRead,
  welfareNotices = readActiveStaffNotices(state),
): MessageBoardItemView[] {
  const needs = projectedNeeds ?? createNeedsYouView(state);
  const livePatients = new Set(needs.flatMap((card) => card.pin?.kind === "patient" ? [card.pin.id] : []));
  const watch = <T>(read: (clinic: GameState, target: string) => T, target = "", wallClock = false): T => {
    const value = read(state, target);
    if (input) {
      input.checks.push({ read, target, value });
      if (wallClock) input.usesWallClock = true;
    }
    return value;
  };
  const events = new Map(state.events.map((event) => [event.id, event]));
  const occurrences = new Map(state.environment.facilityConditionOccurrences.map((occurrence) => [occurrence.id, occurrence]));
  const renewedOccurrences = supersededConditionOccurrenceIds(state.environment.facilityConditionOccurrences);
  const feed = createMessageBoardView(state).flatMap((item): MessageBoardItemView[] => {
    const event = events.get(item.id);
    const occurrence = occurrences.get(item.id);
    // Advancement already has a milestone; eligibility is not a resolved problem.
    if (occurrence?.conditionKey === "progression_eligible" && occurrence.resolvedAtFacilityTick != null) return [];
    if (occurrence?.resolvedAtFacilityTick === null && guidanceOwnsCondition(state, occurrence.conditionKey)) return [];
    if (!occurrence && state.alertHumor.guidanceTips && item.persistent &&
      (item.category === "guidance" || item.id.startsWith("persistent.environment.") || item.id.startsWith("persistent.progress.")) &&
      ["build_mode", "staff_role", "room", "employee", "litter", "water_cooler", "advertising", "goal"].includes(item.targetType ?? "")) return [];
    if (event?.type === "water_cooler_low" && guidanceOwnsCondition(state, "empty_water_cooler") &&
      watch(waterIsLow)) return [];
    if ((occurrence?.conditionKey === "low_cash" || occurrence?.conditionKey === "no_cash") && occurrence.resolvedAtFacilityTick === null &&
      state.alertHumor.guidanceTips?.history.some(tip => tip.tipId === "tip.cash.manual-consult") && watch(guidanceDeliveryUnlocked)) return [];
    if (renewedOccurrences.has(item.id)) return [];
    if ((event?.definitionId === "alert.patient.departure-risk" && livePatients.has(event.encounterId ?? "")) ||
      (item.id.startsWith("event.patient-departure-risk.") && item.targetId && livePatients.has(item.targetId))) return [];
    const base = { ...item, speaker: clinicFeedSpeaker(state, item, event, occurrence), showAttentionMarker: false, priority: item.priority === "flavor" ? "flavor" as const : "informational" as const, rowKind: "event" as const };
    if (event?.type === "ambient_message") return [{ ...base, rowKind: "humor", speaker: ambientSpeaker(item.message) }];
    if (event?.type === "staff_quit") return [{ ...base, rowKind: "resolved", speaker: "Handled", actionLabel: undefined, targetType: undefined, targetId: undefined }];
    if (event?.type === "facility_level_advanced" || event?.type === "success_message") {
      if (event.id === LEVEL_FIVE_INSPECTION_UNLOCK_EVENT_ID) {
        // One persisted event projects a milestone and its stable next-step tip.
        // This adds no repeat emission, attention item or ordinary-tip cadence change.
        return [{ ...base, rowKind: "milestone", speaker: "Milestone", actionLabel: undefined, targetType: undefined, targetId: undefined },
          { ...base, id: `${event.id}.tip`, rowKind: "tip", category: "guidance", speaker: "Goals",
            title: "Your first inspection", message: LEVEL_FIVE_INSPECTION_UNLOCK_TIP,
            action: { kind: "show_goals" }, actionLabel: "Show Goals", targetType: undefined, targetId: undefined }];
      }
      if (event.id === "event.facility-level-4-complete" && PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility.maximumPlayableLevel >= 5) {
        return [{ ...base, rowKind: "milestone", speaker: "Milestone", title: "Level 4 goals complete",
          message: "The Level 4 goals were completed. Check Goals to advance.", actionLabel: undefined, targetType: undefined, targetId: undefined }];
      }
      if (event.id === "event.facility-level-4-complete") {
        // Old saved event text stays immutable; present the current terminal
        // copy without replaying the earned milestone or opening the live cap.
        return [{ ...base, rowKind: "milestone", speaker: "Milestone", title: "Level 4 goals complete",
          message: "Level 4 goals complete. Keep playing; the clinic is still open.", actionLabel: undefined, targetType: undefined, targetId: undefined }];
      }
      return [{ ...base, rowKind: "milestone", speaker: "Milestone", actionLabel: undefined, targetType: undefined, targetId: undefined }];
    }
    if (event?.definitionId === "alert.patient.departure-risk") {
      const name = state.encounters[event.encounterId ?? ""]?.patientDisplayName ?? "The patient";
      return [{ ...base, rowKind: "resolved", speaker: "Handled", message: `${name} was close to walking out. That warning ended.`, actionLabel: undefined, targetType: undefined, targetId: undefined }];
    }
    if (occurrence?.resolvedAtFacilityTick != null) {
      // The legacy board can briefly attach active targets to a historical
      // occurrence. Keep the handled row's cleared fields in the same order.
      const { actionLabel: _label, targetType: _targetType, targetId: _targetId, ...handled } = base;
      return [{ ...handled, rowKind: "resolved", speaker: "Handled", message: `${item.title ?? "Clinic condition"} was resolved.`,
        timeLabel: facilityTimeLabel(state, occurrence.resolvedAtFacilityTick), sortKey: occurrence.resolvedAtFacilityTick,
        actionLabel: undefined, targetType: undefined, targetId: undefined }];
    }
    if (event?.type === "staff_departure_risk" || item.id.startsWith("event.staff-departure-risk.")) {
      if (needs.some((card) => card.kind === "payroll")) return [];
      const employee = state.employees.find((candidate) => candidate.id === event?.target?.id);
      return [{ ...base, message: employee && employeeDepartureRiskIsActive(state, employee, PROTOTYPE_DOMAIN_CONTEXT)
        ? "Next payroll needs more cash. Current money controls cannot cover it in one step."
        : "An earlier payroll warning ended.", rowKind: employee && employeeDepartureRiskIsActive(state, employee, PROTOTYPE_DOMAIN_CONTEXT) ? "event" : "resolved",
        targetType: "money", targetId: undefined, actionLabel: "Show money" }];
    }
    const key = occurrence?.conditionKey;
    if (key === "no_receptionist" && state.employees.some((employee) => employee.staffRoleDefinitionId === "staff.receptionist" && isEmployeeAssignedToOperationalRoom(state, employee.id))) return [];
    // Retired proxy alerts remain in saved history, but do not teach false fixes.
    if (key === "waiting_room_crowded" || item.id === "persistent.facility.waiting-room-crowded") return [];
    if (key === "dirty_cleanliness") {
      const evs = state.employees.find((employee) => employee.staffRoleDefinitionId === "staff.evs_worker" && isEmployeeAssignedToOperationalRoom(state, employee.id));
      if (evs) return [];
      const remedy = watch(evsRemedy);
      return [{ ...base, message: "Room cleanliness is low. EVS coverage restores it; room upgrades do not.", actionLabel: remedy?.actionLabel, action: remedy?.action, targetType: undefined, targetId: undefined }];
    }
    if (item.targetType === "water_cooler" || event?.type === "water_cooler_low") {
      const action: ClinicAlertAction = { kind: "refill_water" };
      const water = watch(waterOffer);
      if (water === "covered") return [];
      if (water === "refilled") return [{ ...base, rowKind: "resolved", message: "The water cooler was refilled.", actionLabel: undefined, targetType: undefined, targetId: undefined }];
      return [{ ...base, action: water === "available" ? action : undefined,
        actionLabel: water === "available" ? "Send founder to refill" : undefined, targetType: undefined, targetId: undefined }];
    }
    if (item.targetType === "litter" || key === "visible_litter") {
      const litter = item.targetId === undefined ? watch(defaultLitterOffer) : watch(litterOffer, item.targetId);
      if (!litter) return [];
      return [{ ...base, action: litter.available ? litter.action : undefined,
        actionLabel: litter.available ? "Send founder to clean" : undefined, targetType: undefined, targetId: undefined }];
    }
    if (item.targetType === "advertising" || key === "advertising_recommended") {
      const offer = watch(advertisingOffer, "", true);
      if (!offer) return [];
      const { action, available } = offer;
      const tier = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.advertising.levels.find((level) => level.level === action.level);
      return [{ ...base, message: "Arrivals are quiet and the clinic has capacity. Local listings can shorten the wait.", action: available ? action : undefined,
        actionLabel: available ? `Raise advertising · ${clinicMoney(tier?.hourlyCost ?? 0)}/hour` : undefined, targetType: undefined, targetId: undefined }];
    }
    if (key === "room_upgrade_requested" || item.id.startsWith("persistent.room-upgrade-requested.")) {
      const room = state.rooms.find((candidate) => candidate.id === item.targetId);
      if (!room) return [{ ...base, message: occurrence?.message ?? item.message, actionLabel: undefined, targetType: undefined, targetId: undefined }];
      const name = getRoomDefinition(room.roomDefinitionId)?.displayName ?? "Room";
      const purchase = watch(upgradeOffer, room.id);
      return [{ ...base, message: `${name} could use an upgrade. ${getRoomUpgradePerPurchaseLabel(room.roomDefinitionId) ?? "Its next upgrade improves the room."}`,
        action: purchase?.action, actionLabel: purchase ? `Upgrade ${name} · ${clinicMoney(purchase.cost)} (+${clinicMoney(getRoomDefinition(room.roomDefinitionId)?.upkeepPerUpgradeLevel ?? 0)}/hour)` : undefined, targetType: undefined, targetId: undefined }];
    }
    if (key === "unavailable_onsite_xray") {
      const remedy = watch(xrayRemedy);
      if (!remedy) return [];
      return [{ ...base, message: "On-site X-ray coverage is unavailable for future orders. Accepted off-site work keeps its route.", ...remedy }];
    }
    if (item.targetType === "emergency_glp1" || key === "low_cash" || key === "no_cash") {
      const action: ClinicAlertAction = { kind: "emergency_consult" };
      const [canRun, cashStatus] = watch(emergencyOffer);
      return [{ ...base, message: cashStatus === "zero" ? "Cash is at zero. Operating costs are still accruing." : cashStatus === "low" ? "Cash is low. Keep operating costs funded." : "The clinic's earlier low-cash warning ended.",
        action: canRun ? action : undefined, actionLabel: canRun ? `Emergency consult · +${clinicMoney(getEmergencyGlp1Status(state).payment)}` : undefined, targetType: canRun ? "money" : undefined, targetId: undefined }];
    }
    if (item.targetType === "staff_role" && item.targetId) {
      const remedy = watch(hireRemedy, item.targetId);
      return [{ ...base, action: remedy?.action, actionLabel: remedy?.actionLabel, targetType: undefined, targetId: undefined,
        message: item.message.replace("Hire one or restore their room assignment.", "Hire coverage when a staff place is free.") }];
    }
    if (item.targetType === "build_mode" && item.targetId) {
      const remedy = watch(buildOrAccessRemedy, item.targetId);
      return [{ ...base, action: remedy?.action, actionLabel: remedy?.actionLabel, targetType: undefined, targetId: undefined }];
    }
    if (item.targetType === "patient" && item.targetId) {
      const action: ClinicAlertAction = { kind: "open_chart", encounterId: item.targetId };
      const canOpen = watch(canOpenPatient, item.targetId);
      return [{ ...base, action: canOpen ? action : undefined, actionLabel: canOpen ? "Open chart" : undefined, targetType: undefined, targetId: undefined }];
    }
    return [base];
  });
  for (const event of state.events.filter((candidate) => candidate.type === "day_rollover")) {
    const snapshot = event.clinicDaySummary;
    const dayNumber = snapshot?.dayNumber ?? Math.floor(event.facilityTick / operatingDayMinutes(PROTOTYPE_DOMAIN_CONTEXT));
    feed.push({
      id: event.id, rowKind: "day_summary", category: "success", priority: "informational", speaker: `End of day ${dayNumber}`,
      title: `End of day ${dayNumber}`, timeLabel: facilityTimeLabel(state, event.facilityTick), sortKey: event.facilityTick - 0.0001,
      message: snapshot ? `${snapshot.patientsSeen} patients seen · ${clinicMoney(snapshot.moneyEarnedCents / 100)} earned · satisfaction ${Math.round(snapshot.satisfactionPercent)}%` : "Day ended. This older save did not record a daily summary.",
      ...(snapshot ? { daySummary: { dayNumber, patientsSeen: snapshot.patientsSeen,
        moneyEarnedLabel: clinicMoney(snapshot.moneyEarnedCents / 100), satisfactionLabel: `${Math.round(snapshot.satisfactionPercent)}%`,
        reviewLine: snapshot.reviewLine, partial: snapshot.partial } } : {}),
    });
  }
  const tipQuotes = new Map((input?.tipQuotes ?? readTipQuotes(state)).map(quote => [quote.receiptId, quote]));
  for (const receipt of state.alertHumor.guidanceTips?.history ?? []) {
    if (receipt.tipId === "tip.staff.salary") {
      const employee = state.employees.find(candidate => candidate.id === receipt.targetKey);
      if (employee && !employee.resignationNotice) {
        feed.push({ id: receipt.id, rowKind: "tip", category: "guidance", priority: "informational", speaker: receipt.speaker,
          message: `Review ${employee.displayName}’s current and expected pay.`, sortKey: receipt.emittedAtTick,
          timeLabel: facilityTimeLabel(state, receipt.emittedAtTick), showAttentionMarker: false,
          guidanceTopicIds: guidanceTopicsForTip(state, receipt.tipId),
          targetType: "employee", targetId: employee.id, actionLabel: "Review pay" });
      }
      continue;
    }
    const candidate = tipQuotes.get(receipt.id);
    feed.push({ id: receipt.id, rowKind: "tip", category: "guidance", priority: "informational", speaker: receipt.speaker,
      message: receipt.message, sortKey: receipt.emittedAtTick, timeLabel: facilityTimeLabel(state, receipt.emittedAtTick),
      guidanceTopicIds: guidanceTopicsForTip(state, receipt.tipId, candidate?.action),
      showAttentionMarker: false, ...(candidate?.action ? { action: { ...candidate.action, tip: { id: receipt.tipId, targetKey: receipt.targetKey } }, actionLabel: candidate.actionLabel } : {}) });
  }
  const history: MessageBoardItemView[] = feed.map((item) => ({ ...item, speaker: item.rowKind === "resolved" ? "Handled" : item.speaker,
    guidanceTopicIds: item.guidanceTopicIds ?? (item.action?.kind === "place_room" && item.action.definitionId === "room.examination" ? ["exam-placement"]
      : item.action?.kind === "restore_access" && state.rooms.some((room) => room.id === (item.action as {roomId: string}).roomId && room.roomDefinitionId === "room.examination") ? ["exam-access"] : undefined),
    message: item.action && item.rowKind !== "tip" ? problemOnlyActionCopy(item.message) : item.message,
  })).sort((left, right) => (left.sortKey ?? 0) - (right.sortKey ?? 0)).slice(-80);
  for (const notice of welfareNotices) {
    const unpaid = notice.cause === "Unpaid payroll";
    history.push({ id: `staff-notice.${notice.id}`, rowKind: "staff_notice", category: "action_required",
      priority: "action_required", persistent: true, showAttentionMarker: true, speaker: unpaid ? "Finance" : "Staff",
      message: `${notice.name} · ${notice.badge}. ${notice.cause}.`, sortKey: notice.atTick,
      timeLabel: facilityTimeLabel(state, notice.atTick), targetType: unpaid ? "money" : "employee",
      targetId: unpaid ? undefined : notice.id, actionLabel: unpaid ? "Show money" : "Open employee" });
  }
  return history;
}

export interface ClinicAlertReuse {
  needsYou?: { inputs: NeedsYouInputs; view: NeedsYouItemView[] };
  messages?: {
    sources: ClinicFeedSources;
    facility: ReturnType<typeof readClinicFeedFacility>;
    board: ReturnType<typeof readClinicBoardInputs>;
    appHiring: ReturnType<typeof appHiringTipInputs>;
    welfareNotices: readonly ActiveStaffNotice[];
    feed: FeedRead;
    clock?: FeedClock;
    view: MessageBoardItemView[];
  };
}

export function projectClinicAlerts(
  state: GameState, progression: ReturnType<typeof getFacilityProgressionStatus>, cache?: ClinicAlertReuse,
  projectedFacility?: ClinicFeedFacility, welfareNotices = readActiveStaffNotices(state), hourlyOperatingCost?: number,
): { messages: MessageBoardItemView[]; needsYou: NeedsYouItemView[] } {
  const posting = cache || state.employees.length
    ? projectedNextOperatingPostingCents(state, PROTOTYPE_DOMAIN_CONTEXT, hourlyOperatingCost) : 0;
  if (!cache) {
    const needsYou = createNeedsYouView(state, readNeedsYouInputs(state, posting));
    return { messages: createClinicFeedView(state, needsYou, undefined, welfareNotices), needsYou };
  }
  const inputs = readNeedsYouInputs(state, state.employees.length ? posting : 0);
  if (!cache.needsYou || !sameViewValue(cache.needsYou.inputs, inputs)) {
    cache.needsYou = { inputs, view: createNeedsYouView(state, inputs) };
  }
  const needsYou = cache.needsYou.view;
  const old = cache.messages;
  const sources = readClinicFeedSources(state, old?.sources);
  const facility = projectedFacility ?? readClinicFeedFacility(state, old?.facility);
  const board = readClinicBoardInputs(state, sources, needsYou, progression, posting > 0 && state.cashCents < posting);
  const appHiring = appHiringTipInputs(state, sources, posting);
  const sameSources = old && sources === old.sources && facility === old.facility;
  const tipQuotes = sameSources && appHiring !== undefined && sameViewValue(appHiring, old.appHiring)
    ? old.feed.tipQuotes : readTipQuotes(state);
  if (sameSources && sameViewValue(welfareNotices, old.welfareNotices) &&
    sameViewValue(board, old.board) && sameViewValue(tipQuotes, old.feed.tipQuotes) &&
    old.feed.checks.every(check => sameViewValue(check.value, check.read(state, check.target)))) {
    if (old.clock && (old.clock.histories !== state.learningHistories || clinicFeedClockHasChanged(cache))) old.clock = readFeedClock(state);
    return { messages: old.view, needsYou };
  }

  const feed: FeedRead = { tipQuotes, checks: [], usesWallClock: false };
  const messages = createClinicFeedView(state, needsYou, feed, welfareNotices);
  cache.messages = { sources, facility, board, appHiring, welfareNotices, feed, view: messages,
    clock: feed.usesWallClock ? readFeedClock(state) : undefined };
  return { messages, needsYou };
}
