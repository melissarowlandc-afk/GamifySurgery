import { GUIDANCE_TIP_POLICY } from "@gamify-surgery/balance-config";
import {
  createGuidanceTipsState, createInitialGameState, gameReducer, getCurrentQuestion, getStaffRoleDefinition,
  PROTOTYPE_DOMAIN_CONTEXT, TUTORIAL_ENCOUNTER_ID, type DomainContext, type GameCommand, type GameState,
} from "../src";

export const campaignId = "public.guidance-signature-work";
export const openingTick = 810;
export const warmTicks = 32;
export const postingMinute = 54;
export const lastMinute = 144;
export const roomId = (name: string) => `${campaignId}.room.${name}`;
export const doorId = (name: string) => `${campaignId}.door.${name}`;
export const employeeId = (name: string) => `${campaignId}.employee.${name}`;

const never = Number.MAX_SAFE_INTEGER;
const wing = [
  ["exam", "examination", []],
  ["pharmacy", "pharmacy", ["pharmacist"]],
  ["collection", "phlebotomy", ["phlebotomist"]],
  ["lab", "laboratory", ["laboratory_technician"]],
  ["ultrasound", "ultrasound", ["imaging_technician"]],
  ["xray", "xray", []],
  ["reading", "reading", ["radiologist", "radiologist", "radiologist", "radiologist"]],
  ["recovery", "periop_recovery", ["periop_nurse", "periop_nurse"]],
  ["endoscopy", "endoscopy", ["endoscopy_nurse", "endoscopist"]],
  ["workshop", "maintenance_workshop", ["repair_person"]],
  ["evs", "evs_closet", ["evs_worker"]],
  ["office", "surgeon_office", ["surgeon"]],
  ["training", "training", []],
  ["waiting", "waiting", []],
] as const;

function reviewedCampaign(): GameState {
  let state = createInitialGameState(undefined, { campaignId, campaignSeed: campaignId, createdAtRealMs: 0 });
  const apply = (command: GameCommand) => {
    state = gameReducer(state, command);
    const receipt = state.operationReceipts[command.operationId];
    if (receipt?.status !== "applied") throw Error(`${command.operationId}: ${receipt?.message}`);
  };
  for (let minute = 1; minute <= 40 && state.encounters[TUTORIAL_ENCOUNTER_ID]?.checkInStatus !== "checked_in"; minute++) {
    apply({ type: "ADVANCE_TICK", operationId: `${campaignId}.intro.${minute}`, advancedAtRealMs: minute * 60_000 });
  }
  apply({ type: "OPEN_CHART", operationId: `${campaignId}.chart`, encounterId: TUTORIAL_ENCOUNTER_ID });
  const question = getCurrentQuestion(state, TUTORIAL_ENCOUNTER_ID);
  const answer = question?.node.answerChoices.find(choice => choice.isCorrect);
  if (!question || !answer) throw Error("Missing bundled review");
  apply({ type: "SUBMIT_ANSWER", operationId: `${campaignId}.review`, encounterId: TUTORIAL_ENCOUNTER_ID,
    decisionNodeId: question.node.id, answerChoiceId: answer.id, reviewedAtMs: state.facilityTick * 60_000 });
  return state;
}

/** A save-shaped public clinic with one or two wings. Compact open footprints
 * leave the real room, work, payroll, guidance and evidence rules in charge. */
export function guidanceClinic(wings: 1 | 2) {
  const bayY = 6 + 5 * (wing.length / 2) * wings;
  const base = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease;
  const context: DomainContext = {
    ...PROTOTYPE_DOMAIN_CONTEXT,
    balanceRelease: {
      ...base, development: { ...base.development, addMoneyAmount: 50_000 },
      facility: {
        ...base.facility, gridWidth: 18, gridHeight: bayY + 8,
        roomDefinitions: base.facility.roomDefinitions.map(definition => {
          const size = definition.id === "room.hallway" ? 1 : 4;
          return { ...definition, width: size, height: size,
            navigation: { blockedTiles: [], primaryAnchor: { x: 1, y: 1 }, staffAnchor: { x: 1, y: 1 },
              patientCareAnchor: { x: 1, y: 1 }, clinicianCareAnchor: { x: 2, y: 1 }, waitingAnchors: [] } };
        }),
      },
    },
  };
  const state = reviewedCampaign();
  const ended = state.encounters[TUTORIAL_ENCOUNTER_ID]!;
  Object.assign(ended, { lifecycle: "resolved", resolutionReason: "completed", resolvedAtFacilityTick: openingTick - 1,
    finalPatientSatisfaction: 100, patientLocation: null, patientMovement: null, pendingResult: null });
  Object.assign(state, {
    facilityLevel: 3, facilityTick: openingTick, simulationSpeed: 4, paused: false, clinicalXp: 500,
    cash: 30_000, cashCents: 3_000_000, operatingAccrualSixtiethCents: 2_930_000 * 60,
    openChartEncounterId: null, attendedEncounterId: null, serviceAppointmentsEnabled: false,
    nextRoutineArrivalTick: never, nextEmployeeDiscussionTick: never, nextExternalRetailOpportunityTick: never,
    nextFinancialPostingTick: openingTick + postingMinute,
  });
  Object.assign(state.environment, { founderLocation: { x: 4, y: bayY + 5 }, founderActivity: null,
    waterCoolerFillPercent: base.environment.waterCoolerLowThreshold,
    nextLitterSpawnTick: openingTick + 58, nextWaterCoolerDrainTick: never, nextAmbientPedestrianTick: never });
  state.retailNextOpportunityTicks["founder:founder"] = never;
  state.alertHumor.lastPatientArrivalTick = null;
  const tips = createGuidanceTipsState(0);
  tips.introductoryCompletedAtTick = 0;
  // Begin three minutes before a persisted, continuously eligible tip ages in.
  tips.eligibleSince["tip.progression.next-step|advance:3"] = openingTick + 3 - GUIDANCE_TIP_POLICY.eligibilityMinutes;
  state.alertHumor.guidanceTips = tips;
  state.serviceIncomeReceipts.push({ id: "receipt.public.first-operation", transactionKey: "public.first-operation",
    incomeLineId: "income.ambulatory_operation", catalogVersion: 1, routeId: null, actorKind: "visitor", actorId: "public.visitor",
    grossAmount: 900, stockCost: 0, netCashDelta: 900, completedAtFacilityTick: openingTick - 4 });
  state.nextServiceIncomeReceiptSequence = 1;

  const front = state.rooms.find(room => room.id === "room.instance.founder_desk")!;
  state.rooms = [{ ...front, x: 3, y: bayY + 4, doorSide: null }];
  state.doors = [
    { id: doorId("front-public"), roomId: front.id, side: "south", offset: 1, exterior: true },
    { id: doorId("front-hall"), roomId: front.id, side: "east", offset: 1, exterior: false },
  ];
  const addRoom = (name: string, definition: string, x: number, y: number) => {
    const room: GameState["rooms"][number] = { id: roomId(name), roomDefinitionId: `room.${definition}`, x, y,
      orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 };
    state.rooms.push(room);
    return room;
  };
  const addEmployee = (name: string, roleName: string, room: GameState["rooms"][number], offset = 0) => {
    const role = getStaffRoleDefinition(`staff.${roleName}`, context)!;
    const id = employeeId(name);
    const location = { x: room.x + 1 + offset % 2, y: room.y + 1 + Math.floor(offset / 2) };
    state.employees.push({ id, staffRoleDefinitionId: role.id, displayName: `Staff ${name}`, appearance: state.founder.appearance,
      hiredAtFacilityTick: 0, salaryPerExpenseInterval: role.salaryPerExpenseInterval, morale: 100,
      trainingLevel: 1, homeRoomInstanceId: room.id, location, path: [location], pathIndex: 0, lastMovedAtFacilityTick: 0,
      lastPraisedAtFacilityTick: null, nextIdleActionAtFacilityTick: never, facilityTask: null });
    state.retailNextOpportunityTicks[`employee:${id}`] = never;
  };
  for (let y = 1; y <= bayY + 5; y++) addRoom(`hall.${y}`, "hallway", 7, y);
  const bathroom = addRoom("bathroom", "bathroom", 3, bayY);
  state.doors.push({ id: doorId("bathroom"), roomId: bathroom.id, side: "east", offset: 1, exterior: false });
  addEmployee("reception", "receptionist", state.rooms[0]!);
  for (let section = 0; section < wings; section++) {
    for (const [index, [key, definition, roles]] of wing.entries()) {
      const name = `${key}.${section}`;
      const west = index % 2 === 0;
      const room = addRoom(name, definition, west ? 3 : 8, 6 + 5 * (Math.floor(index / 2) + section * wing.length / 2));
      state.doors.push({ id: doorId(name), roomId: room.id, side: west ? "east" : "west", offset: 1, exterior: false });
      roles.forEach((role, slot) => addEmployee(`${name}.${slot}`, role, room, slot));
    }
  }
  // Deliberately unsorted, including multiple doors and coworkers at one home.
  state.doors.reverse();
  state.employees.reverse();
  const reception = state.employees.find(employee => employee.id === employeeId("reception"))!;
  reception.morale = 72;
  reception.lastPraisedAtFacilityTick = openingTick + warmTicks + 1 - base.environment.praiseCooldownMinutes;

  return { state, context, bayY };
}
