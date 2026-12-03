import {
  DIAGNOSTIC_READING_WORKSTATIONS, RADIOLOGIST_OUTSIDE_INCOME_LINE_ID, RADIOLOGIST_READ_INCOME,
  getEmployeeTrainingPercent,
} from "@gamify-surgery/balance-config";
import {
  PROTOTYPE_DOMAIN_CONTEXT, TUTORIAL_ENCOUNTER_ID, createInitialGameState, gameReducer,
  getCurrentQuestion, getRadiologistReadingStation, getReadingWorkMinutes,
  type GameCommand, type GameState,
} from "../src";

export const campaignId = "public.bounded-journal";
export const openingMinute = 720;
export const bucketCount = 551;
const receiptCount = 50;
const later = Number.MAX_SAFE_INTEGER;
const context = PROTOTYPE_DOMAIN_CONTEXT;

function apply(state: GameState, command: GameCommand) {
  const next = gameReducer(state, command);
  if (next.operationReceipts[command.operationId]?.status !== "applied") throw Error(command.operationId);
  return next;
}

function reviewedCampaign() {
  let state = createInitialGameState(context, { campaignId, campaignSeed: campaignId, createdAtRealMs: 0 });
  for (let minute = 1; minute <= 40 && state.encounters[TUTORIAL_ENCOUNTER_ID]?.checkInStatus !== "checked_in"; minute++) {
    state = apply(state, { type: "ADVANCE_TICK", operationId: `${campaignId}.warm.${minute}`, advancedAtRealMs: minute * 60_000 });
  }
  state = apply(state, { type: "OPEN_CHART", encounterId: TUTORIAL_ENCOUNTER_ID, operationId: `${campaignId}.chart` });
  const question = getCurrentQuestion(state, TUTORIAL_ENCOUNTER_ID);
  const answer = question?.node.answerChoices.find(choice => choice.isCorrect);
  if (!question || !answer) throw Error("Missing bundled tutorial review");
  return apply(state, { type: "SUBMIT_ANSWER", encounterId: TUTORIAL_ENCOUNTER_ID, operationId: `${campaignId}.review`,
    decisionNodeId: question.node.id, answerChoiceId: answer.id, reviewedAtMs: state.facilityTick * 60_000 });
}

/** Save-shaped public clinic. Three staggered ongoing reads settle one per
 * minute. Each payment displaces the oldest of 50 individual receipts. */
export function journalClinic() {
  const state = reviewedCampaign();
  Object.assign(state, { facilityLevel: 3, facilityTick: openingMinute, simulationSpeed: 4, paused: false,
    cash: 100_000, cashCents: 10_000_000, encounters: {}, openChartEncounterId: null, attendedEncounterId: null,
    nextRoutineArrivalTick: later, nextEmployeeDiscussionTick: later, nextFinancialPostingTick: later,
    nextExternalRetailOpportunityTick: later, serviceAppointmentsEnabled: false });
  Object.assign(state.environment, { founderActivity: null, nextLitterSpawnTick: later, nextAmbientPedestrianTick: later });
  state.retailNextOpportunityTicks["founder:founder"] = later;

  const roomId = `${campaignId}.reading`;
  state.rooms.push({ id: roomId, roomDefinitionId: "room.reading", x: 33, y: 20,
    orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 });
  for (let y = 21; y <= 28; y++) {
    state.rooms.push({ id: `${campaignId}.hall.${y}`, roomDefinitionId: "room.hallway", x: 32, y,
      orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 });
  }
  state.doors.push({ id: `${campaignId}.reading-door`, roomId, side: "west", offset: 1, exterior: false },
    { id: `${campaignId}.desk-door`, roomId: "room.instance.founder_desk", side: "west", offset: 0, exterior: false });

  const role = context.balanceRelease.facility.staffRoleDefinitions.find(row => row.id === "staff.radiologist")!;
  const fee = RADIOLOGIST_READ_INCOME.outsideFee;
  const baselineMinutes = RADIOLOGIST_READ_INCOME.outsideDurationMinutes;
  const employeeReductionPercent = getEmployeeTrainingPercent(role.id, 5);
  const durationMinutes = getReadingWorkMinutes(baselineMinutes, employeeReductionPercent, 1);
  state.outsideRadiologyReads = DIAGNOSTIC_READING_WORKSTATIONS.slice(0, 3).map((station, index) => {
    const id = `${campaignId}.reader.${index}`;
    const employee: GameState["employees"][number] = { id, staffRoleDefinitionId: role.id, displayName: `Reader ${index + 1}`,
      appearance: state.founder.appearance, hiredAtFacilityTick: 0, salaryPerExpenseInterval: role.salaryPerExpenseInterval,
      morale: 95, trainingLevel: 5, homeRoomInstanceId: roomId, readingStationId: station.id,
      location: { x: 33, y: 20 }, path: [], pathIndex: 0, lastMovedAtFacilityTick: 0, lastPraisedAtFacilityTick: null,
      nextIdleActionAtFacilityTick: later, facilityTask: null };
    employee.location = getRadiologistReadingStation(state, employee, context)!.location;
    state.employees.push(employee);
    state.retailNextOpportunityTicks[`employee:${id}`] = later;
    return { version: "outside-radiology-read.v1", sequence: receiptCount + index, employeeId: id, roomInstanceId: roomId,
      stationId: station.id, startedAtFacilityTick: openingMinute + 1 + index - durationMinutes,
      lastObservedAtFacilityTick: openingMinute, baselineMinutes, employeeReductionPercent, upgradeLevel: 1, durationMinutes, fee };
  });

  const oldestReceiptMinute = openingMinute - receiptCount + 1;
  state.serviceIncomeReceipts = Array.from({ length: receiptCount }, (_, index) => {
    const transactionKey = `income.outside-read.${index}`;
    return { id: `${transactionKey}.${index}`, transactionKey, incomeLineId: RADIOLOGIST_OUTSIDE_INCOME_LINE_ID, catalogVersion: 1,
      routeId: null, actorKind: "remote", actorId: state.employees[index % state.employees.length]!.id,
      grossAmount: fee, stockCost: 0, netCashDelta: fee, completedAtFacilityTick: oldestReceiptMinute + index };
  });
  state.nextServiceIncomeReceiptSequence = receiptCount;
  const totals = { inHouseReads: 0, inHouseIncomeCents: 0, outsideReads: receiptCount, outsideIncomeCents: receiptCount * fee * 100 };
  state.radiologistReadIncome = { version: "radiologist-read-income.v1", nextOutsideReadSequence: receiptCount + state.employees.length,
    dayNumber: 2, facilityLevel: state.facilityLevel, today: { ...totals }, thisLevel: { ...totals } };
  // The first displaced receipt shares the existing final bucket's minute.
  // Starting on the next tick, one bucket expires and one arrives each minute.
  state.historyCompaction = { version: "history-compaction.v1", outsideReadReceipts: Array.from({ length: bucketCount }, (_, index) => {
    const count = index % 3 + 1;
    return [oldestReceiptMinute - bucketCount + 1 + index, count, count * fee * 100];
  }) };
  return state;
}

export const tickCommands: GameCommand[] = Array.from({ length: 7 }, (_, index) => ({
  type: "ADVANCE_TICK", operationId: `${campaignId}.tick.${index + 1}`, advancedAtRealMs: openingMinute * 60_000 + (index + 1) * 250,
}));
