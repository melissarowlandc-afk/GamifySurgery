import { getPrototypeAlertDefinition, isPrototypeEventSuppressedFromPlayerFeed } from "@gamify-surgery/balance-config";
import {
  PROTOTYPE_DOMAIN_CONTEXT, SECOND_TUTORIAL_ENCOUNTER_ID, TUTORIAL_ENCOUNTER_ID,
  employeeDepartureRiskIsActive, evaluateFacilityOperationalAlertConditions, getFacilityProgressionStatus,
  guidanceOwnsCondition, isImmutableEvidenceJson, patientDepartureRiskIsActive,
  type DomainEvent, type GameState,
} from "@gamify-surgery/game-domain";
import type { NeedsYouItemView } from "../ui/types";
import { sameViewValue } from "./viewSectionValues";

const balance = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease;
const noRows: readonly never[] = [];
const informationalConditionTitle: Readonly<Record<string, string | undefined>> = {
  room_upgrade_requested: "alert.patient.room-upgrade-requested",
  advertising_recommended: "alert.advertising.recommended",
};

function snapshotValue<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value) && isImmutableEvidenceJson(value)) return value;
  if (Array.isArray(value)) return value.map(snapshotValue) as T;
  return Object.fromEntries(Object.entries(value).map(([key, detail]) => [key, snapshotValue(detail)])) as T;
}

type TipHistory = NonNullable<GameState["alertHumor"]["guidanceTips"]>["history"];
type Occurrences = GameState["environment"]["facilityConditionOccurrences"];
export interface ClinicFeedSources {
  level: GameState["facilityLevel"];
  guided: boolean;
  events: readonly DomainEvent[];
  occurrences: readonly Occurrences[number][];
  tips: readonly TipHistory[number][];
  patientEvents: readonly DomainEvent[];
  watchedConditions: ReadonlySet<string>;
  watchedAttention: ReadonlySet<string>;
}

export function readClinicFeedSources(state: GameState, old?: ClinicFeedSources): ClinicFeedSources {
  const { events } = state;
  const occurrences = state.environment.facilityConditionOccurrences;
  const tips = state.alertHumor.guidanceTips?.history ?? noRows;
  const guided = Boolean(state.alertHumor.guidanceTips);
  const sameEvents = old && sameViewValue(old.events, events);
  const sameOccurrences = old && sameViewValue(old.occurrences, occurrences);
  const sameTips = old && sameViewValue(old.tips, tips);
  if (old && old.level === state.facilityLevel && old.guided === guided && sameEvents && sameOccurrences && sameTips) return old;

  const savedEvents = sameEvents ? old.events : snapshotValue(events);
  const patientEvents = sameEvents ? old.patientEvents : savedEvents.filter(event =>
    (event.encounterId || event.target?.kind === "encounter") && event.type !== "patient_arrived" &&
    event.type !== "result_ready" && !isPrototypeEventSuppressedFromPlayerFeed(event.type, event.definitionId));
  const watchedConditions = new Set<string>();
  const watchedAttention = new Set<string>();
  for (const row of occurrences) {
    const guidanceOwns = guidanceOwnsCondition(state, row.conditionKey);
    // Raw occurrence IDs determine suppression in the Feed. A handled
    // informational condition keeps its fixed title after rematerialization.
    if (row.conditionKey === "progression_eligible" && row.resolvedAtFacilityTick != null ||
      row.resolvedAtFacilityTick === null && guidanceOwns ||
      row.resolvedAtFacilityTick != null && row.priority === "informational" &&
        row.definitionId === informationalConditionTitle[row.conditionKey]) continue;
    watchedConditions.add(row.conditionKey);
    // For a handled guidance row, reopening the board condition can only
    // change its category when the board would give it an attention marker.
    if (!guidanceOwns || row.priority === "action_required") watchedAttention.add(row.conditionKey);
  }
  return { level: state.facilityLevel, guided, events: savedEvents, occurrences: sameOccurrences ? old.occurrences : snapshotValue(occurrences),
    tips: sameTips ? old.tips : snapshotValue(tips), patientEvents, watchedConditions, watchedAttention };
}

export interface ClinicFeedFacility {
  rooms: {
    id: string; definitionId: string; x: number; y: number; orientation: number;
    doorSide: GameState["rooms"][number]["doorSide"]; upgrade: number; maintenance: string | undefined;
  }[];
  doors: readonly GameState["doors"][number][];
  staff: { id: string; name: string; roleId: string; home: string | null; repairing: string | null;
    readingStation: GameState["employees"][number]["readingStationId"] }[];
}

export function readClinicFeedFacility(state: GameState, old?: ClinicFeedFacility): ClinicFeedFacility {
  const repairTarget = (employee: GameState["employees"][number]) =>
    employee.facilityTask?.kind === "repair_room" ? employee.facilityTask.targetId ?? null : null;
  if (old && old.rooms.length === state.rooms.length && old.staff.length === state.employees.length &&
    sameViewValue(old.doors, state.doors) && state.rooms.every((room, index) => {
      const prior = old.rooms[index]!;
      return room.id === prior.id && room.roomDefinitionId === prior.definitionId && room.x === prior.x && room.y === prior.y &&
        room.orientation === prior.orientation && room.doorSide === prior.doorSide &&
        room.upgradeLevel === prior.upgrade && room.maintenance?.status === prior.maintenance;
    }) && state.employees.every((employee, index) => {
      const prior = old.staff[index]!;
      return employee.id === prior.id && employee.displayName === prior.name && employee.staffRoleDefinitionId === prior.roleId &&
        employee.homeRoomInstanceId === prior.home && employee.readingStationId === prior.readingStation && repairTarget(employee) === prior.repairing;
    })) return old;
  return {
    rooms: state.rooms.map(room => ({ id: room.id, definitionId: room.roomDefinitionId, x: room.x, y: room.y,
      orientation: room.orientation, doorSide: room.doorSide, upgrade: room.upgradeLevel, maintenance: room.maintenance?.status })),
    doors: snapshotValue(state.doors),
    staff: state.employees.map(employee => ({ id: employee.id, name: employee.displayName, roleId: employee.staffRoleDefinitionId,
      home: employee.homeRoomInstanceId, repairing: repairTarget(employee), readingStation: employee.readingStationId })),
  };
}

function eventAttention(state: GameState, event: DomainEvent): boolean | undefined {
  const definition = event.definitionId && getPrototypeAlertDefinition(event.definitionId);
  const actionable = (event.alertCategory ?? (definition || undefined)?.category ??
    (event.priority === "action_required" || event.priority === "critical" ? "action_required" : "success")) === "action_required";
  if (!actionable) return undefined;
  const encounter = state.encounters[event.encounterId ?? ""];
  if (event.definitionId === "alert.patient.check-in-unattended") return encounter?.checkInStatus === "awaiting_staff";
  if (event.type !== "patience_warning" && event.type !== "encounter_settled") return undefined;
  if (!encounter || encounter.lifecycle === "resolved") return false;
  if (event.definitionId === "alert.patient.leaving") return encounter.patientMovement?.kind === "leaving_after_walkout";
  if (event.definitionId === "alert.patient.departure-risk") return patientDepartureRiskIsActive(state, encounter);
  if (event.type === "encounter_settled") return encounter.lifecycle === "resolved_summary_available";
  return (encounter.lifecycle === "waiting_unopened" || encounter.lifecycle === "active_action_required") &&
    state.openChartEncounterId !== encounter.id && encounter.patientMovement?.kind !== "leaving_after_walkout";
}

function legacyProgression(state: GameState, sources: ClinicFeedSources, status: ReturnType<typeof getFacilityProgressionStatus>) {
  if (state.alertHumor.guidanceTips) return null; // The Feed suppresses the legacy persistent rows.
  if (status.eligible) return sources.occurrences.some(row => row.conditionKey === "progression_eligible") ? null : state.facilityTick;
  if (!state.facilityLevel || state.cash < balance.emergencyGlp1.lowCashAlertThreshold ||
    [TUTORIAL_ENCOUNTER_ID, SECOND_TUTORIAL_ENCOUNTER_ID].some(id => state.encounters[id]?.resolutionReason !== "completed")) return null;
  const unmet = status.requirements.filter(requirement => !requirement.met);
  return unmet.find(requirement => requirement.id.startsWith("progression.room.") || requirement.id.startsWith("progression.staff.")) ?? unmet[0];
}

/** Values read by the legacy board underneath the Feed. Check only names,
 * attention, active conditions and legacy rows that can affect the Feed. */
export function readClinicBoardInputs(
  state: GameState, sources: ClinicFeedSources, needs: readonly NeedsYouItemView[],
  progression: ReturnType<typeof getFacilityProgressionStatus>,
  underfunded: boolean,
) {
  const live = new Set(needs.flatMap(card => card.pin?.kind === "patient" ? [card.pin.id] : []));
  const patientEvents = sources.patientEvents.map(event => {
    const patient = state.encounters[event.encounterId ?? event.target?.id ?? ""];
    return [patient?.patientDisplayName, eventAttention(state, event),
      live.has(event.encounterId ?? "") && event.definitionId === "alert.patient.departure-risk"];
  });
  const active = [...sources.watchedAttention].filter(key =>
    state.alertHumor.conditionActiveSinceTicks[key] !== undefined);
  const condition = sources.watchedConditions;
  // The board's finance and progression conditions have fixed targets and
  // copy at this level. Reuse the already-read progression and cash brackets.
  const operational = [
    condition.has("no_cash") && state.cash <= 0,
    condition.has("low_cash") && state.cash > 0 && state.cash < balance.emergencyGlp1.lowCashAlertThreshold,
    condition.has("progression_eligible") && progression.eligible,
    condition.has("advertising_recommended") || condition.has("room_upgrade_requested")
      ? evaluateFacilityOperationalAlertConditions(state).filter(row =>
        (row.conditionKey === "advertising_recommended" || row.conditionKey === "room_upgrade_requested") && condition.has(row.conditionKey))
      : noRows,
  ];
  const payrollCard = needs.some(card => card.kind === "payroll");
  const staffRisks = underfunded && !payrollCard ? state.employees.flatMap(employee =>
    employeeDepartureRiskIsActive(state, employee, PROTOTYPE_DOMAIN_CONTEXT)
      ? [[employee.id, state.alertHumor.conditionLastEmittedTicks[`staff.departure-risk:${employee.id}`]]] : []) : noRows;
  return [patientEvents, [...live].sort(), active, operational, payrollCard, staffRisks, legacyProgression(state, sources, progression)];
}
