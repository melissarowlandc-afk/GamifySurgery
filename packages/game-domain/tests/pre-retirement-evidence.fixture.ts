import { createHash } from "node:crypto";
import {
  createInitialGameState, gameReducer, getCurrentQuestion, TUTORIAL_ENCOUNTER_ID,
  type GameCommand, type GameState, type RetailExternalActorState, type RetailOperationState,
  type ServiceOperationState,
} from "../src";

const prefix = "public.retirement";
const later = Number.MAX_SAFE_INTEGER;
const kiosk = (index: number) => `${prefix}.coffee.${index}`;
export const linkedTripId = `${prefix}.trip.0`;
export const departingTripId = `${prefix}.leaving`;
export const guardedServiceId = `${prefix}.service.0`;
export const guardedEncounterId = `${prefix}.encounter.0`;

export function sha256(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export const fsrsBytes = (state: GameState) => JSON.stringify([state.learningHistories, state.reviewIntents]);
export const tickCommands = (state: GameState): GameCommand[] => [1, 2].map(offset => ({
  type: "ADVANCE_TICK",
  operationId: `${prefix}.tick.${offset}`,
  advancedAtRealMs: state.createdAtRealMs + (state.facilityTick + offset) * 60_000,
}));

function apply(state: GameState, command: GameCommand) {
  const next = gameReducer(state, command);
  const receipt = next.operationReceipts[command.operationId];
  if (receipt?.status !== "applied") throw new Error(`${command.operationId}: ${receipt?.message}`);
  return next;
}

function reviewedOpening() {
  let state = createInitialGameState(undefined, { campaignId: prefix, campaignSeed: prefix, createdAtRealMs: 0 });
  for (let minute = 1; minute <= 40 && state.encounters[TUTORIAL_ENCOUNTER_ID]?.checkInStatus !== "checked_in"; minute++) {
    state = apply(state, { type: "ADVANCE_TICK", operationId: `${prefix}.warm.${minute}`, advancedAtRealMs: minute * 60_000 });
  }
  state = apply(state, { type: "OPEN_CHART", encounterId: TUTORIAL_ENCOUNTER_ID, operationId: `${prefix}.open` });
  const question = getCurrentQuestion(state, TUTORIAL_ENCOUNTER_ID);
  const answer = question?.node.answerChoices.find(choice => choice.isCorrect);
  if (!question || !answer) throw new Error("Missing public tutorial review");
  return apply(state, { type: "SUBMIT_ANSWER", encounterId: TUTORIAL_ENCOUNTER_ID, operationId: `${prefix}.review`,
    decisionNodeId: question.node.id, answerChoiceId: answer.id, reviewedAtMs: state.facilityTick * 60_000 });
}

function visitor(state: GameState, id: string): RetailExternalActorState {
  return { id, kind: "retail_visitor", displayName: id, appearance: state.founder.appearance,
    linkedServiceOperationId: null, linkedEncounterId: null, lifecycle: "departed", location: null, path: [],
    pathIndex: 0, lastMovedAtFacilityTick: 0, activeRetailOperationId: null };
}

function trip(state: GameState, id: string, actorId: string, index: number): RetailOperationState {
  return { id, incomeLineId: "income.coffee", catalogVersion: 1, actorKind: "retail_visitor", actorId,
    displayName: actorId, appearance: state.founder.appearance, linkedServiceOperationId: null, authorizedOrderId: null,
    status: "completed", createdAtFacilityTick: 0, waitDeadlineFacilityTick: later, startedAtFacilityTick: 0,
    completedAtFacilityTick: 1, quoteGross: 5, quoteStockCost: 1, outletRoomInstanceId: kiosk(index),
    outletDurationMinutes: 2, staffRoleDefinitionId: null, servingEmployeeId: null,
    location: { x: index === 0 ? 32 : 37, y: 26 }, returnLocation: null, path: [], pathIndex: 0,
    lastMovedAtFacilityTick: 1, purchaseEndsAtFacilityTick: null, cancellationReason: null };
}

function service(index: number): ServiceOperationState {
  return { id: `${prefix}.service.${index}`, incomeLineId: "income.collection", catalogVersion: 1,
    actorKind: "visitor", actorId: `${prefix}.service-visitor.${index}`, displayName: `Visitor ${index}`, appearance: null,
    status: "completed", createdAtFacilityTick: 0, waitDeadlineFacilityTick: 1, startedAtFacilityTick: 0,
    completedAtFacilityTick: index < 3 ? 1 : 2, cancelledAtFacilityTick: null, quoteFee: 0, phaseIndex: 1,
    phaseStartedAtFacilityTick: 0, phaseEndsAtFacilityTick: 1, reservedRoomInstanceIds: [], reservedEmployeeIds: [],
    providerReservation: null, location: null, path: [], pathIndex: 0, lastMovedAtFacilityTick: 1, cancellationReason: null };
}

/** A public save-shaped opening near the retention boundary. The test commands
 * move actors, charge purchases, admit receipts and retire history in the reducer. */
export function evidenceClinic() {
  let state = reviewedOpening();
  Object.assign(state, { facilityLevel: 3, cash: 100_000, cashCents: 10_000_000,
    nextRoutineArrivalTick: later, nextEmployeeDiscussionTick: later, nextFinancialPostingTick: later,
    nextExternalRetailOpportunityTick: later, serviceAppointmentsEnabled: false });
  state.environment.nextLitterSpawnTick = later;
  state.environment.nextAmbientPedestrianTick = later;
  state.retailNextOpportunityTicks["founder:founder"] = later;
  for (let x = 31; x <= 38; x++) {
    state = apply(state, { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: `${prefix}.hall.${x}`,
      x, y: 27, orientation: 0, operationId: `${prefix}.place.${x}` });
  }
  state = apply(state, { type: "PLACE_DOOR", roomId: "room.instance.founder_desk", side: "north", offset: 2,
    doorId: `${prefix}.front`, operationId: `${prefix}.door.front` });
  for (const [index, x] of [[0, 31], [1, 37]] as const) {
    state = apply(state, { type: "PLACE_ROOM", roomDefinitionId: "room.coffee_kiosk", roomId: kiosk(index),
      x, y: 25, orientation: 0, operationId: `${prefix}.place.coffee.${index}` });
    state = apply(state, { type: "PLACE_DOOR", roomId: kiosk(index), side: "south", offset: index === 0 ? 1 : 0,
      doorId: `${prefix}.kiosk-door.${index}`, operationId: `${prefix}.door.coffee.${index}` });
  }
  state = apply(state, { type: "SET_SIMULATION_SPEED", speed: 4, operationId: `${prefix}.speed` });

  const source = state.encounters[TUTORIAL_ENCOUNTER_ID]!;
  for (let index = 0; index < 13; index++) {
    const id = `${prefix}.encounter.${index}`;
    const row = structuredClone(source);
    Object.assign(row, { id, arrivalClass: "routine", lifecycle: "resolved", resolutionReason: "completed",
      resolvedAtFacilityTick: index < 3 ? 1 : 2, finalPatientSatisfaction: 95,
      patientLocation: null, patientMovement: null, pendingResult: null });
    state.encounters[id] = row;
  }
  // An open chart keeps the oldest terminal encounter out of the retirement tail.
  state.openChartEncounterId = guardedEncounterId;
  state.serviceOperations = Array.from({ length: 13 }, (_, index) => service(index));
  state.serviceOperations[0]!.departureItinerary = { version: "service-departure-itinerary.v1", status: "completed",
    choiceKind: "retail", selectedAtFacilityTick: 0, completedAtFacilityTick: 1, linkedTripId, retailIncomeLineId: "income.coffee" };

  for (let index = 0; index < 12; index++) {
    const actor = visitor(state, `${prefix}.visitor.${index}`);
    state.retailExternalActors.push(actor);
    state.retailOperations.push(trip(state, `${prefix}.trip.${index}`, actor.id, 0));
    state.retailOrders.push({ id: `${prefix}.order.${index}`, actorKind: "retail_visitor", actorId: actor.id,
      incomeLineId: "income.pharmacy_pickup", allowance: 1, fulfilledQuantity: 1, createdAtFacilityTick: 0 });
  }
  // A saved returning shopper exits on tick two. Put its trip and actor ahead
  // of the finished tail so they retire with the just-settled terminal values.
  const leaving = visitor(state, `${prefix}.departing`);
  const path = [{ x: 2, y: 32 }, { x: 1, y: 32 }, { x: 0, y: 32 }, { x: -1, y: 32 }];
  Object.assign(leaving, { lifecycle: "departing", location: path[0], path, activeRetailOperationId: departingTripId });
  state.retailExternalActors.unshift(leaving);
  state.retailOperations.unshift({ ...trip(state, departingTripId, leaving.id, 0), status: "leaving",
    location: path[0]!, path, completedAtFacilityTick: null, lastMovedAtFacilityTick: state.facilityTick });

  for (const index of [0, 1]) {
    const actor = visitor(state, `${prefix}.buying.${index}`);
    const pending = trip(state, `${prefix}.purchase.${index}`, actor.id, index);
    Object.assign(actor, { lifecycle: "onsite", location: pending.location, activeRetailOperationId: pending.id,
      // This live shopper references the oldest terminal service operation.
      linkedServiceOperationId: index === 0 ? guardedServiceId : null });
    Object.assign(pending, { status: "purchasing", completedAtFacilityTick: null, purchaseEndsAtFacilityTick: state.facilityTick + index + 1 });
    state.retailExternalActors.push(actor);
    state.retailOperations.push(pending);
  }
  return withMovingStaff(state, 1);
}

export function withMovingStaff(state: GameState, count: number) {
  const next = structuredClone(state);
  if (count > 1) {
    const hall = next.rooms.find(room => room.id === `${prefix}.hall.31`)!;
    for (let x = 7; x <= 30; x++) for (let y = 24; y <= 27; y++) {
      next.rooms.push({ ...hall, id: `${prefix}.annex.${x}.${y}`, x, y });
    }
  }
  for (let index = next.employees.length; index < count; index++) {
    const id = `${prefix}.walker.${index}`;
    const path = Array.from({ length: 7 }, (_, step) => ({ x: (index === 0 ? 31 : 8 + index) + step, y: 27 }));
    next.employees.push({ id, displayName: `Staff ${index}`, staffRoleDefinitionId: "staff.imaging_technician",
      appearance: state.founder.appearance, hiredAtFacilityTick: 0, salaryPerExpenseInterval: 20, morale: 75, trainingLevel: 1,
      homeRoomInstanceId: null, location: path[0]!, path, pathIndex: 0, lastMovedAtFacilityTick: state.facilityTick,
      lastPraisedAtFacilityTick: null, nextIdleActionAtFacilityTick: later, facilityTask: null });
    next.retailNextOpportunityTicks[`employee:${id}`] = later;
  }
  return next;
}

export const sharedFingerprints = {
  evidence: {
    ids: "b138f7bf39ec6c1c4d012d803f1733f6d499061e8edff6f59091c1ee6cec370b",
    records: "1185b6e8445e6efe4a82864646916210b720656e090d650c1355715d859e42a1",
    patches: "65499ce7aad5bfba436801060128bf75a9f65cdd096d2cab216724a682613095",
    fsrs: "eb4bd6dffd9cbd2cb46eb172861bd887f9cf059124d70068f84466bfc1c4ce97",
  },
  journal: {
    rows: "14d422c5fc3e79d8c01a20a46e9c9aca03a0c5cd65c00317a8165351642c568a",
    rowChecksums: "117ecda99974f746922142096b3c2840bd082dcfd433b996901d239eadf92d7c",
    encoded: "2157af996aa1cb7c290af2a830b0b90c5047110e19686de391de521354a0b728",
  },
} as const;

// Select by the complete opening bytes, before either measured tick. The
// unreleased staff metadata carries through the state and recovery bodies.
const stateFingerprints = {
  // Release 57
  "0a034e631a1280dce8c08dbddb3bffbc6770b9cc6d49f2804e2c8434cea9cacd": {
    tickFormat3: "9bba699c5872bdb1d8758c83a15ab1c58d11d2605b509ffb0d02c8d2cd77cbe6",
    recovery: {
      checkpoint: "013c5106c582ebcaf4a62000a4ef89c2c3901fa9ae691bced7a6b78b8475d5de",
      recoveryState: "ecdb231d562d2639f299a17cb941b52aaaac37e1f89eee87b9ac7664f579e2a4",
      format3: "3e0bc6c38e0359965da0c884af17c80dd735bd3404b05496057f03ab60debb9d",
      format3BodyBytes: [514540, 514700],
    },
  },
  // Shared tree with unreleased morale M1/M2
  "02338f136d66d8b77e649d38242bb568f1fc7d9607d41500957ad478353409be": {
    tickFormat3: "48eb53e25f0d35f7be13067cb4d1e4529ab043efe58e03e4815a22b22471ee37",
    recovery: {
      checkpoint: "01f4d79978019d4d3dfa4d92ae88c4c48e1edf1f8529fdfd4741412956a45d92",
      recoveryState: "ced770480b211e1ee2ddcf3f26fdf681eac527b635d71fc1524c6d83d7f5ee9c",
      format3: "c112a03fdcf5a1dd9fa13f5b13dba630bce84d7a0237d67e7cb9fa9f90ff414e",
      format3BodyBytes: [514570, 514730],
    },
  },
} as const;

export function fingerprintsFor(openingHash: string) {
  const pins = stateFingerprints[openingHash as keyof typeof stateFingerprints];
  if (!pins) throw new Error(`Unrecognized synthetic clinic opening SHA-256 ${openingHash}`);
  return pins;
}
