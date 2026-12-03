import {
  createInitialGameState, deserializeGameState, gameReducer, getCurrentQuestion,
  serializeGameState, type GameCommand, type GameState, type PlacedRoom,
} from "@gamify-surgery/game-domain";
import { addGiftQaVisitor } from "../../../tests/fixtures/level-five-gift-retail";
import { createLevelFiveStateQaState } from "../../../tests/fixtures/level-five-state";

export const giftShopId = "room.qa.level5.gift";

export const giftShopEdits = [
  { command: { type: "MOVE_ROOM", operationId: "b022.move", roomId: giftShopId, x: 31, y: 14 },
    geometry: { x: 31, y: 14, orientation: 0 } },
  { command: { type: "ROTATE_ROOM", operationId: "b022.rotate", roomId: giftShopId },
    geometry: { x: 34, y: 18, orientation: 90 } },
  { command: { type: "APPLY_REMODEL_PLAN", operationId: "b022.remodel",
    rooms: [{ roomId: giftShopId, x: 32, y: 14, orientation: 0 }] },
    geometry: { x: 32, y: 14, orientation: 0 } },
] as const satisfies readonly { command: GameCommand; geometry: Pick<PlacedRoom, "x" | "y" | "orientation"> }[];

function apply(state: GameState, command: GameCommand): GameState {
  const next = gameReducer(state, command);
  if (next.operationReceipts[command.operationId]?.status !== "applied") {
    throw new Error(`Synthetic clinic command was rejected (${command.operationId}).`);
  }
  return next;
}

function tick(state: GameState, prefix: string): GameState {
  return apply(state, { type: "ADVANCE_TICK", operationId: `${prefix}.${state.facilityTick}`, advancedAtRealMs: 0 });
}

function reviewedLearningHistory() {
  let state = createInitialGameState(undefined, {
    campaignId: "campaign.b022.fsrs", campaignSeed: "b022.fsrs", createdAtRealMs: 0,
  });
  const encounterId = Object.keys(state.encounters)[0]!;
  for (let step = 0; step < 150; step++) {
    const question = getCurrentQuestion(state, encounterId);
    if (question) {
      return apply(state, { type: "SUBMIT_ANSWER", operationId: "b022.fsrs.answer", encounterId,
        decisionNodeId: question.node.id, answerChoiceId: question.node.answerChoices.find(choice => choice.isCorrect)!.id,
        reviewedAtMs: 1_000 }).learningHistories;
    }
    const encounter = state.encounters[encounterId]!;
    state = encounter.lifecycle === "waiting_unopened" && encounter.checkInStatus === "checked_in"
      ? apply(state, { type: "OPEN_CHART", operationId: `b022.fsrs.open.${step}`, encounterId })
      : tick(state, "b022.fsrs.tick");
  }
  throw new Error("The synthetic tutorial did not reach its first review.");
}

export function createGiftShopVisitClinic(): GameState {
  let state = createLevelFiveStateQaState("gift");
  // Keep a public door reachable in each layout so access changes cannot mask the save regression.
  for (const [x, y] of [[33, 20], [33, 19], [33, 18], [33, 17], [32, 17]] as const) {
    const hallId = `b022.hall.${x}.${y}`;
    state = apply(state, { type: "PLACE_ROOM", operationId: hallId, roomId: hallId,
      roomDefinitionId: "room.hallway", x, y, orientation: 0 });
  }
  state.learningHistories = reviewedLearningHistory();
  state.giftRetailDemand!.nextOpportunityAtFacilityTick = Number.MAX_SAFE_INTEGER;
  state.nextExternalRetailOpportunityTick = Number.MAX_SAFE_INTEGER;
  state.retailNextOpportunityTicks = Object.fromEntries(
    ["founder:founder", ...state.employees.map(employee => `employee:${employee.id}`)]
      .map(id => [id, Number.MAX_SAFE_INTEGER]),
  );
  if (state.paused) state = apply(state, { type: "SET_PAUSED", operationId: "b022.play", paused: false });

  for (const actorId of ["b022.companion.1", "b022.companion.2", "b022.visitor"]) {
    const isVisitor = actorId === "b022.visitor";
    // Both companions return to their standing spot in the shop after paying.
    const actor = addGiftQaVisitor(state, actorId, isVisitor, { x: 35, y: isVisitor ? 21 : 20 });
    if (!isVisitor) actor.kind = "companion";
    state = apply(state, { type: "START_RETAIL_PURCHASE", operationId: `b022.buy.${actorId}`,
      incomeLineId: "income.gift_shop", actorKind: actor.kind, actorId });
    const settled = () => {
      const trip = state.retailOperations.find(row => row.actorId === actorId)!;
      // The third shopper still has a live exit route clear of the edited room.
      return isVisitor ? trip.status === "leaving" && trip.location.y >= 22 : trip.status === "completed";
    };
    for (let step = 0; step < 100 && !settled(); step++) state = tick(state, "b022.retail.tick");
    if (!settled()) throw new Error(`Synthetic visit did not reach its expected stage (${actorId}).`);
  }

  state = apply(state, { type: "SET_PAUSED", operationId: "b022.pause", paused: true });
  return deserializeGameState(serializeGameState(state));
}

/** Recreate the written-by-old-build shape even after the build command is fixed. */
export function createLegacyBrokenGiftShopSave(control: GameState): GameState {
  const { command } = giftShopEdits[0];
  const shop = control.rooms.find(room => room.id === giftShopId)!;
  const carry = (point: { x: number; y: number }) => ({ x: point.x + command.x - shop.x, y: point.y + command.y - shop.y });
  const moved = apply(control, command);
  return { ...moved, retailOperations: control.retailOperations.map(trip => trip.status === "completed"
    ? { ...trip, location: carry(trip.location), returnLocation: trip.returnLocation && carry(trip.returnLocation) }
    : trip) };
}
