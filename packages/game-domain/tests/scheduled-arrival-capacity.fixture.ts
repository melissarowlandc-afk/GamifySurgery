import { getServiceIncomeLine } from "@gamify-surgery/balance-config";
import {
  PROTOTYPE_DOMAIN_CONTEXT, TUTORIAL_ENCOUNTER_ID, createInitialGameState,
  gameReducer, getCurrentQuestion, getStaffRoleDefinition,
  type DomainContext, type GameCommand, type GameState, type PlacedRoom,
} from "@gamify-surgery/game-domain";

export const campaignId = "public.scheduled-capacity";
export const openingMinute = 800;
export const warmTicks = 32;
export const lastTick = 168;
export const postingTick = 90;
const later = Number.MAX_SAFE_INTEGER;
export const roomId = (name: string) => `${campaignId}.room.${name}`;
export const doorId = (name: string) => `${campaignId}.door.${name}`;
export const employeeId = (name: string) => `${campaignId}.employee.${name}`;

// Use the bundled tutorial and normal answer submission to carry real FSRS
// cards, logs and review intents into the synthetic clinic.
function reviewedCampaign(): GameState {
  let state = createInitialGameState(undefined, { campaignId, campaignSeed: campaignId, createdAtRealMs: 0 });
  const apply = (command: GameCommand) => {
    state = gameReducer(state, command);
    if (state.operationReceipts[command.operationId]?.status !== "applied") throw new Error(command.operationId);
  };
  for (let minute = 1; minute <= 40 && state.encounters[TUTORIAL_ENCOUNTER_ID]?.checkInStatus !== "checked_in"; minute++) {
    apply({ type: "ADVANCE_TICK", operationId: `${campaignId}.warm.${minute}`, advancedAtRealMs: minute * 60_000 });
  }
  apply({ type: "OPEN_CHART", operationId: `${campaignId}.chart`, encounterId: TUTORIAL_ENCOUNTER_ID });
  const question = getCurrentQuestion(state, TUTORIAL_ENCOUNTER_ID);
  const answer = question?.node.answerChoices.find(choice => choice.isCorrect);
  if (!question || !answer) throw new Error("Missing bundled tutorial review");
  apply({ type: "SUBMIT_ANSWER", operationId: `${campaignId}.review`, encounterId: TUTORIAL_ENCOUNTER_ID,
    decisionNodeId: question.node.id, answerChoiceId: answer.id, reviewedAtMs: state.facilityTick * 60_000 });
  return state;
}

export function arrivalClinic() {
  const context: DomainContext = {
    ...PROTOTYPE_DOMAIN_CONTEXT,
    balanceRelease: {
      ...PROTOTYPE_DOMAIN_CONTEXT.balanceRelease,
      facility: {
        ...PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility,
        gridWidth: 24, gridHeight: 30,
        // Open, compact footprints keep the test independent of artwork masks.
        roomDefinitions: PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility.roomDefinitions.map(definition => {
          const size = definition.id === "room.hallway" ? 1 : 4;
          return { ...definition, width: size, height: size, requiredRoomDefinitionIds: [], navigation: {
            blockedTiles: [], primaryAnchor: { x: 1, y: 1 }, staffAnchor: { x: 1, y: 1 }, waitingAnchors: [],
            patientCareAnchor: { x: 1, y: 1 }, clinicianCareAnchor: { x: 2, y: 1 },
            ...(definition.id === "room.periop_recovery" ? { careStations: [
              { id: "N3", kind: "periop_bed" as const, patientAnchor: { x: 1, y: 1 }, facing: "north" as const },
              { id: "N4", kind: "periop_bed" as const, patientAnchor: { x: 2, y: 1 }, facing: "north" as const },
            ] } : {}),
          } };
        }),
      },
    },
  };
  const state = reviewedCampaign();
  Object.assign(state, { facilityLevel: 4, facilityTick: openingMinute, simulationSpeed: 4, paused: false,
    cash: 50_000, cashCents: 5_000_000, encounters: {}, openChartEncounterId: null, attendedEncounterId: null,
    nextRoutineArrivalTick: later, nextEmployeeDiscussionTick: later, nextExternalRetailOpportunityTick: later,
    nextFinancialPostingTick: openingMinute + postingTick, operatingAccrualSixtiethCents: 5_100_000 * 60,
    serviceAppointmentsEnabled: true });
  Object.assign(state.environment, { founderLocation: { x: 4, y: 27 }, founderActivity: null,
    nextLitterSpawnTick: later, nextWaterCoolerDrainTick: later, nextAmbientPedestrianTick: later });
  state.retailNextOpportunityTicks["founder:founder"] = later;

  const front = state.rooms.find(room => room.id === "room.instance.founder_desk")!;
  state.rooms = [{ ...front, x: 3, y: 26, doorSide: null }];
  state.doors = [
    { id: doorId("public"), roomId: front.id, side: "south", offset: 1, exterior: true },
    { id: doorId("front"), roomId: front.id, side: "east", offset: 1, exterior: false },
  ];
  const addRoom = (name: string, definition: string, x: number, y: number): PlacedRoom => {
    const room: PlacedRoom = { id: roomId(name), roomDefinitionId: `room.${definition}`, x, y,
      orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 };
    state.rooms.push(room);
    return room;
  };
  const wing = (name: string, definition: string, side: "east" | "west", y: number) => {
    const room = addRoom(name, definition, side === "east" ? 3 : 8, y);
    state.doors.push({ id: doorId(name), roomId: room.id, side, offset: 1, exterior: false });
    return room;
  };
  for (let y = 3; y <= 28; y++) addRoom(`hall.${y}`, "hallway", 7, y);
  for (let x = 8; x <= 14; x++) addRoom(`recovery-hall.${x}`, "hallway", x, 18);

  const endoscopy = wing("endoscopy", "endoscopy", "west", 19);
  const recovery = addRoom("recovery", "periop_recovery", 12, 19);
  state.doors.push({ id: doorId("recovery"), roomId: recovery.id, side: "north", offset: 1, exterior: false });
  const operating = wing("or", "ambulatory_or", "west", 3);
  const ultrasound = wing("ultrasound", "ultrasound", "west", 13);
  wing("xray", "xray", "west", 8);
  const collection = wing("collection", "phlebotomy", "east", 13);
  const exam = wing("exam", "examination", "east", 3);
  wing("training", "training", "east", 22);
  wing("workshop", "maintenance_workshop", "east", 18);

  const addEmployee = (name: string, roleName: string, room: PlacedRoom, morale = 95) => {
    const role = getStaffRoleDefinition(`staff.${roleName}`, context)!;
    const id = employeeId(name), location = { x: room.x + 1, y: room.y + 1 };
    state.employees.push({ id, staffRoleDefinitionId: role.id, displayName: role.displayName,
      appearance: state.founder.appearance, hiredAtFacilityTick: 0, salaryPerExpenseInterval: role.salaryPerExpenseInterval,
      morale, trainingLevel: 1, homeRoomInstanceId: room.id, location, path: [location], pathIndex: 0,
      lastMovedAtFacilityTick: 0, lastPraisedAtFacilityTick: null, nextIdleActionAtFacilityTick: later, facilityTask: null });
    state.retailNextOpportunityTicks[`employee:${id}`] = later;
  };
  addEmployee("endoscopy", "endoscopy_nurse", endoscopy);
  addEmployee("recovery", "periop_nurse", recovery);
  addEmployee("or", "or_nurse", operating);
  addEmployee("imaging", "imaging_technician", ultrasound);
  const insolvency = context.balanceRelease.insolvency;
  addEmployee("collection", "phlebotomist", collection, insolvency.employeeQuittingThreshold + insolvency.moraleDecayPerPosting);
  addEmployee("app", "app", exam);

  operating.maintenance = { status: "due", completedUses: context.balanceRelease.environment.levelThreeSupport.maintenanceUseThreshold,
    dueAtFacilityTick: openingMinute, outOfServiceAtFacilityTick: openingMinute + warmTicks + 1, appliedUseKeys: [] };

  // Persisted clocks near their due point. Past arrivals let reinstated lines
  // resume their real cadence after an outage clears their next-arrival timer.
  state.nextServiceAppointmentTicks = {
    "income.endoscopy": openingMinute + 38, "income.advanced_endoscopy": openingMinute + 39,
    "income.ambulatory_operation": openingMinute + 34, "income.ultrasound": openingMinute + 70,
    "income.xray": openingMinute + 58, "income.collection": openingMinute + postingTick,
    [`income.app_consult:${exam.id}`]: openingMinute + 38,
  };
  for (const [line, due] of Object.entries(state.nextServiceAppointmentTicks)) {
    const cadence = getServiceIncomeLine(line)?.operation?.arrivalCadenceMinutes;
    if (cadence) state.lastServiceAppointmentTicks[line] = due - cadence;
  }
  return { state, context };
}
