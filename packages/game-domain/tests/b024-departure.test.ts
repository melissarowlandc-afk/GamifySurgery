import { describe, expect, it } from "vitest";
import { getServiceIncomeLine } from "@gamify-surgery/balance-config";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint, findCareAwareFacilityPath,
  gameReducer, getFacilityAccessValidation, getFacilityWalkableTileKeys, getRoomCareAnchor, getRoomSalePreview,
  serializeGameState, type GameCommand, type GameState, type GridPoint,
} from "../src";
import { withFacilityRouteGraphBuildObserverForTest } from "../src/facilityNavigation";
import { integrationReviewTime } from "../../../tests/fixtures/level-five-integration";
import { createLevelFiveStateQaContext, createLevelFiveStateQaState } from "../../../tests/fixtures/level-five-state";
import {
  activeShopper, actor, beginEndoscopy, blockedExit, Clinic, companion, context, deviceReopen, dischargeClinic,
  dischargeShopId, door, doorCells, evidenceReopen, formatThreeReopen, getDefinition, giftLine, giftReceipts,
  inside, paidDischargeClinic, publicExit, retainedGardenCompanion, room, samePoint, serviceExitBound,
  servicePreparationMinutes, serviceVisitor, shopId, travelMinutes, travelRate, trip,
} from "./b024-clinic.fixture";
import { doorRemodelFixture, EXAM, PATIENT, SOUTH } from "./build-mode-door-remodel.fixture";

const endoscopy = "income.endoscopy";
const originalGiftDoor = "b024.discharge.original";
const alternateGiftDoor = { type: "PLACE_DOOR", doorId: "b024.discharge.replacement", roomId: dischargeShopId,
  side: "west", offset: 0 } as const;
const alternateExamDoor = { type: "PLACE_DOOR", doorId: "b024.exam.north", roomId: EXAM,
  side: "north", offset: 0 } as const;
const offscreen = (point?: GridPoint) => !!point && point.y >= context.balanceRelease.facility.gridHeight &&
  (point.x < 0 || point.x >= context.balanceRelease.facility.gridWidth);

function paidVisit(state: GameState, id: string) {
  const visitor = serviceVisitor(state, id);
  expect(visitor).toMatchObject({ status: "leaving", departureItinerary: { status: "completed", retailIncomeLineId: giftLine } });
  const receipts = state.serviceIncomeReceipts;
  expect(receipts.map(row => row.incomeLineId)).toEqual([endoscopy, giftLine]);
  const line = getServiceIncomeLine(giftLine)!;
  expect(receipts[1]).toMatchObject({ actorId: visitor.actorId, grossAmount: line.fee, stockCost: line.retail!.stockCost });
  expect(new Set(receipts.map(row => row.transactionKey)).size).toBe(2);
  expect(Object.values(state.learningHistories).filter(history => history.reviews.length > 0)).toHaveLength(1);
  return { visitor, receipts, histories: state.learningHistories, intents: state.reviewIntents };
}

function expectDischarge(clinic: Clinic, id: string, minutes: number, through?: ReturnType<typeof doorCells>) {
  const opening = clinic.state, accepted = paidVisit(opening, id);
  const anchor = accepted.visitor.visitorTravel!.offscreenEndpoint;
  const firstCompanion = companion(opening, id)!;
  expect(firstCompanion.location).toBeTruthy();
  let visitorMoved = false, companionMoved = false, passedOpening = !through;
  let previous = opening;
  const finished = clinic.advanceUntil(state => {
    const visitor = serviceVisitor(state, id), paired = companion(state, id);
    const priorVisitor = serviceVisitor(previous, id), priorCompanion = companion(previous, id);
    visitorMoved ||= !!visitor.location && !samePoint(visitor.location, accepted.visitor.location);
    companionMoved ||= !!paired?.location && !samePoint(paired.location, firstCompanion.location);
    if (visitor.location && visitor.path.length > 1) {
      expect(visitor.path[visitor.pathIndex]).toEqual(visitor.location);
      expect(visitor.path.at(-1)).toEqual(anchor);
      if (through) {
        const traveled = visitor.path.slice(0, visitor.pathIndex + 1);
        passedOpening ||= traveled.some((point, index) => samePoint(point, through.inside) &&
          traveled.slice(index + 1).some(next => samePoint(next, through.outside)));
      }
    }
    if (priorVisitor.status === "leaving" && visitor.status === "completed") {
      expect(priorVisitor.path.at(-1)).toEqual(anchor);
      expect(priorVisitor.path.length - 1 - priorVisitor.pathIndex).toBeLessThanOrEqual(travelRate);
    }
    if (priorCompanion?.location && !paired?.location) {
      const remaining = priorCompanion.path.length - 1 - priorCompanion.pathIndex;
      // The linked companion can finish by following an offscreen primary or
      // by reaching the endpoint of its own retained sidewalk path.
      expect(offscreen(priorCompanion.path.at(-1)) && remaining <= travelRate ||
        (priorCompanion.location.y >= anchor.y && Math.abs(priorCompanion.location.x - anchor.x) <= travelRate)).toBe(true);
    }
    previous = state;
    return visitor.status === "completed" && !paired?.location;
  }, minutes);
  const visitor = serviceVisitor(clinic.state, id), paired = companion(clinic.state, id);
  expect.soft(finished, `${minutes} minutes at the shipped travel rate. Visitor ${visitor.status} at ${JSON.stringify(visitor.location)}; companion ${paired?.lifecycle} at ${JSON.stringify(paired?.location)} (${paired?.movementWaitReason ?? "no wait"})`).toBe(true);
  expect.soft({ visitorMoved, companionMoved, passedOpening }).toEqual({ visitorMoved: true, companionMoved: true, passedOpening: true });
  expect(visitor).toMatchObject({ id: accepted.visitor.id, actorId: accepted.visitor.actorId, visitorTravel: { offscreenEndpoint: anchor } });
  expect(paired?.movementWaitReason).not.toBe(blockedExit);
  expect(clinic.state.serviceIncomeReceipts).toEqual(accepted.receipts);
  expect(clinic.state.learningHistories).toEqual(accepted.histories);
  expect(clinic.state.reviewIntents).toEqual(accepted.intents);
  expect(clinic.state.cashCents).toBe(opening.cashCents);
}

describe("Case 1 — a paid Endoscopy visitor and companion leave a stable clinic", () => {
  it.each(["continuous", "format 3 at the paid contact"] as const)("clears both figures, %s", async mode => {
    const { clinic, id } = paidDischargeClinic();
    const opening = paidVisit(clinic.state, id);
    const route = serviceExitBound(clinic.state, id);
    expect(inside(room(clinic.state, dischargeShopId), opening.visitor.location)).toBe(true);
    expect(samePoint(route.primary.at(-1), route.endpoint)).toBe(true);
    if (mode !== "continuous") {
      clinic.pause();
      const opening = clinic.state;
      clinic.state = await formatThreeReopen(opening);
      expect(clinic.state).toEqual(opening);
      clinic.play();
    }
    const original = doorCells(door(clinic.state, originalGiftDoor), room(clinic.state, dischargeShopId));
    expectDischarge(clinic, id, route.minutes, original);
  });

  it("keeps the no-shop Endoscopy departure and single care receipt working", () => {
    const clinic = dischargeClinic(false), id = beginEndoscopy(clinic);
    const settled = clinic.advanceUntil(state => serviceVisitor(state, id).status === "completed" &&
      !companion(state, id)?.location, servicePreparationMinutes(clinic.state));
    expect(settled).toBe(true);
    expect(clinic.state.serviceIncomeReceipts.map(row => row.incomeLineId)).toEqual([endoscopy]);
    expect(serviceVisitor(clinic.state, id)).toMatchObject({ status: "completed", location: null });
  });
});

describe("Case 2 — reachable replacements serve the existing care and departure", () => {
  it("keeps the paid service departure using a new section on the original wall after reopen", () => {
    const { clinic, id } = paidDischargeClinic();
    const previous = paidVisit(clinic.state, id);
    clinic.pause();
    clinic.apply({ type: "REMOVE_DOOR", doorId: originalGiftDoor });
    expect(clinic.command({ type: "SET_PAUSED", paused: false })).toMatchObject({
      status: "rejected", message: expect.stringMatching(/Gift Shop.*reachable door/i),
    });
    clinic.apply(alternateGiftDoor);
    expect(getFacilityAccessValidation(clinic.state, context).valid).toBe(true);
    const route = serviceExitBound(clinic.state, id);
    expect(serviceVisitor(clinic.state, id).location).toEqual(previous.visitor.location);
    expect(clinic.state.serviceIncomeReceipts).toEqual(previous.receipts);
    clinic.state = evidenceReopen(createGameEvidenceCheckpoint(clinic.state));
    const replacement = doorCells(door(clinic.state, alternateGiftDoor.doorId), room(clinic.state, dischargeShopId));
    clinic.play();
    expectDischarge(clinic, id, route.minutes, replacement);
  });

  it("keeps a queued care patient's accepted walk through the new Examination Room opening", () => {
    const seeded = doorRemodelFixture("inbound", true);
    // The generated patient's existing public walking_to_care cursor remains
    // intact. Model a retained queue assignment for that same arrival.
    seeded.encounters[PATIENT]!.queuedCareRoomInstanceId = EXAM;
    const clinic = new Clinic(deviceReopen(seeded), "inbound.exam");
    const previous = clinic.state.encounters[PATIENT]!;
    const goal = previous.patientMovement!.path.at(-1)!;
    expect(previous.patientMovement?.kind).toBe("walking_to_care");
    clinic.pause();
    clinic.apply(alternateExamDoor);
    clinic.apply({ type: "REMOVE_DOOR", doorId: SOUTH });
    const next = clinic.state.encounters[PATIENT]!;
    expect(next).toMatchObject({ id: previous.id, queuedCareRoomInstanceId: EXAM, patientLocation: previous.patientLocation });
    const cells = doorCells(door(clinic.state, alternateExamDoor.doorId), room(clinic.state, EXAM));
    const planned = next.patientMovement!.path;
    expect(planned.some((point, index) => samePoint(point, cells.outside) && samePoint(planned[index + 1], cells.inside))).toBe(true);
    const independent = findCareAwareFacilityPath(clinic.state, context, next.patientLocation!, goal, new Set([EXAM]));
    expect(independent.at(-1)).toEqual(goal);
    clinic.state = deviceReopen(clinic.state);
    clinic.play();
    expect(clinic.advanceUntil(state => samePoint(state.encounters[PATIENT]?.patientLocation, goal),
      travelMinutes(independent) + 1)).toBe(true);
    expect(clinic.state.serviceIncomeReceipts).toEqual(seeded.serviceIncomeReceipts);
  });
});

function walkoutClinic() {
  const clinic = new Clinic(doorRemodelFixture("assigned", true), "walkout");
  const patient = clinic.state.encounters[PATIENT]!, examination = room(clinic.state, EXAM);
  patient.patientLocation = getRoomCareAnchor(examination, getDefinition(examination.roomDefinitionId)!, "patient");
  patient.waiting.patienceExempt = false;
  patient.idleWaitingSinceTick = 0;
  patient.patientSatisfaction = 0;
  patient.lastSatisfactionDecayAtTick = 0;
  const { idleGraceMinutes, decayIntervalMinutes } = context.balanceRelease.patientSatisfaction;
  clinic.state.facilityTick = idleGraceMinutes + decayIntervalMinutes;
  clinic.tick();
  const accepted = clinic.state.encounters[PATIENT]!;
  expect(accepted.patientMovement?.kind).toBe("leaving_after_walkout");
  expect(inside(examination, accepted.patientLocation)).toBe(true);
  return clinic;
}

function sell(clinic: Clinic, roomId: string) {
  clinic.pause();
  const before = deviceReopen(clinic.state);
  const sale = getRoomSalePreview(before, roomId, context)!;
  const result = applyGameEvidenceCommand(createGameEvidenceCheckpoint(before), {
    type: "SELL_ROOM", operationId: `b024.sell.${roomId}`, roomId, saleConfirmationToken: sale.confirmationToken,
  }, context);
  expect(result.state.operationReceipts[`b024.sell.${roomId}`]?.status).toBe("applied");
  expect(result.state.rooms.some(row => row.id === roomId)).toBe(false);
  expect(getFacilityAccessValidation(result.state, context).valid).toBe(true);
  const undo = applyGameEvidenceBuildUndo(result.checkpoint, before, `b024.undo.${roomId}`);
  const bytes = serializeGameState(before);
  expect(serializeGameState(deviceReopen(undo.state)) === bytes, "Device sale Undo is exact").toBe(true);
  expect(serializeGameState(evidenceReopen(undo.checkpoint)) === bytes, "Format-3 sale Undo is exact").toBe(true);
  clinic.state = evidenceReopen(result.checkpoint);
  expect(clinic.state.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
  expect(clinic.state.learningHistories).toEqual(before.learningHistories);
  clinic.play();
}

function expectWalkout(clinic: Clinic, goal: GridPoint, minutes: number) {
  const before = clinic.state, patient = before.encounters[PATIENT]!;
  let moved = false, reachedExit = false, last = patient;
  expect(offscreen(goal)).toBe(true);
  const settled = clinic.advanceUntil(state => {
    const current = state.encounters[PATIENT]!;
    if (current.patientLocation) {
      moved ||= !samePoint(current.patientLocation, patient.patientLocation);
      if (current.patientMovement) {
        expect(current.patientMovement.path.at(-1)).toEqual(goal);
        expect(current.patientMovement.path[current.patientMovement.pathIndex]).toEqual(current.patientLocation);
      }
    } else if (last.patientLocation && last.patientMovement) {
      reachedExit = samePoint(last.patientMovement.path.at(-1), goal) &&
        last.patientMovement.path.length - 1 - last.patientMovement.pathIndex <= travelRate;
    }
    last = current;
    return current.lifecycle === "resolved";
  }, minutes);
  expect(settled && moved && reachedExit, `The accepted walkout must exit by minute ${minutes}; still at ${JSON.stringify(last.patientLocation)}`).toBe(true);
  expect(last).toMatchObject({ id: PATIENT, resolutionReason: "walkout", patientLocation: null });
  expect(clinic.state.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
  expect(clinic.state.learningHistories).toEqual(before.learningHistories);
}

describe("Case 3 — selling an occupied footprint preserves accepted departure", () => {
  it("reopens and settles a completed Gift handoff after sale, with exact Undo", () => {
    const { clinic, id } = paidDischargeClinic();
    const accepted = serviceVisitor(clinic.state, id), route = serviceExitBound(clinic.state, id);
    sell(clinic, dischargeShopId);
    expect(serviceVisitor(clinic.state, id).location).toEqual(accepted.location);
    expectDischarge(clinic, id, route.minutes);
  });

  it("keeps the ordinary walkout after the room sale leaves no walkable tile at the retained origin", () => {
    const clinic = walkoutClinic();
    const accepted = clinic.state.encounters[PATIENT]!;
    const cursor = accepted.patientMovement!, path = cursor.path.slice(cursor.pathIndex), goal = path.at(-1)!;
    const origin = accepted.patientLocation!;
    sell(clinic, EXAM);
    expect(clinic.state.encounters[PATIENT]?.patientLocation).toEqual(origin);
    const floor = getFacilityWalkableTileKeys(clinic.state.rooms, getDefinition, clinic.state.doors);
    expect(floor.size).toBeGreaterThan(0);
    // All other rooms are connected, yet a fresh walk from the saved origin
    // cannot start on the vanished floor. The accepted exit still belongs to this patient.
    expect(clinic.state.rooms.some(placed => inside(placed, origin))).toBe(false);
    expectWalkout(clinic, goal, travelMinutes(path) + 1);
  });

  it("keeps the same ordinary walkout through the alternate Examination Room opening", () => {
    const clinic = walkoutClinic();
    const patient = clinic.state.encounters[PATIENT]!, goal = patient.patientMovement!.path.at(-1)!;
    clinic.pause();
    clinic.apply({ type: "REMOVE_DOOR", doorId: SOUTH });
    expect(clinic.command({ type: "SET_PAUSED", paused: false })).toMatchObject({
      status: "rejected", message: expect.stringMatching(/Examination Room.*reachable door/i),
    });
    clinic.apply(alternateExamDoor);
    const route = publicExit(clinic.state, patient.patientLocation!);
    expect(route.at(-1)).toEqual(goal);
    clinic.state = deviceReopen(clinic.state);
    clinic.play();
    expectWalkout(clinic, goal, travelMinutes(route) + 1);
  });

  it("keeps the unconfirmed active care sale guard and the unpaid Gift Shop sale control", () => {
    const care = dischargeClinic(false), id = beginEndoscopy(care);
    expect(care.advanceUntil(state => serviceVisitor(state, id).status === "in_service" &&
      serviceVisitor(state, id).reservedRoomInstanceIds.includes("qa.endoscopy.0"), servicePreparationMinutes(care.state))).toBe(true);
    care.pause();
    const before = care.state, active = serviceVisitor(before, id);
    expect(getRoomSalePreview(before, "qa.endoscopy.0", context)!.dismissedEmployees.length).toBeGreaterThan(0);
    expect(care.command({ type: "SELL_ROOM", roomId: "qa.endoscopy.0" })).toMatchObject({
      status: "rejected", message: expect.stringMatching(/confirm the named employee dismissals/i),
    });
    expect(serviceVisitor(care.state, id)).toEqual(active);
    expect(care.state.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);

    const shop = activeShopper("inside"), shopper = trip(shop.state);
    const exit = publicExit(shop.state, shopper.location);
    sell(shop, shopId);
    expect(shop.advanceUntil(state => actor(state)?.lifecycle === "departed", travelMinutes(exit) + 1)).toBe(true);
    expect(giftReceipts(shop.state)).toEqual([]);
  });
});

describe("Case 6 — a retained companion exits from the exact Garden bench", () => {
  it("reopens the legacy native contact and walks through the approved public approach", () => {
    const { clinic, id, bench, approach, minutes } = retainedGardenCompanion();
    clinic.state = evidenceReopen(createGameEvidenceCheckpoint(deviceReopen(clinic.state)));
    expect(actor(clinic.state, id)?.location).toEqual(bench);
    expect(approach[0]).toEqual(bench);
    expect(getFacilityAccessValidation(clinic.state, context).valid).toBe(true);
    const garden = clinic.state.rooms.find(placed => placed.roomDefinitionId === "room.indoor_garden")!;
    const opening = doorCells(clinic.state.doors.find(row => row.roomId === garden.id)!, garden);
    let moved = false, usedOpening = false, last = actor(clinic.state, id)!;
    const histories = clinic.state.learningHistories;
    clinic.play();
    const done = clinic.advanceUntil(state => {
      const current = actor(state, id)!;
      if (current.location) {
        moved ||= !samePoint(current.location, bench);
        if (current.path.length > 1) {
          expect(current.path[current.pathIndex]).toEqual(current.location);
          const walked = current.path.slice(0, current.pathIndex + 1);
          usedOpening ||= walked.some((point, index) => samePoint(point, opening.inside) &&
            walked.slice(index + 1).some(next => samePoint(next, opening.outside)));
        }
      } else {
        expect(offscreen(last.path.at(-1))).toBe(true);
        expect(last.path.length - 1 - last.pathIndex).toBeLessThanOrEqual(travelRate);
      }
      last = current;
      return current.lifecycle === "departed";
    }, minutes);
    expect(done && moved, `After ${minutes} minutes: ${JSON.stringify(last.location)} (${last.movementWaitReason ?? "no wait"})`).toBe(true);
    expect(usedOpening, "The retained companion crosses the Garden's legal opening").toBe(true);
    expect(last).toMatchObject({ id, lifecycle: "departed", location: null });
    expect(last.movementWaitReason).not.toBe(blockedExit);
    expect(clinic.state.learningHistories).toEqual(histories);
    expect(clinic.state.serviceIncomeReceipts).toEqual([]);
  });
});

it("Control: ordinary Level 5 ticks retain zero full route-graph builds and the released save sizes", () => {
  const context = createLevelFiveStateQaContext();
  let state = createLevelFiveStateQaState("integration-running", context);
  expect(state.rooms).toHaveLength(87);
  const openingBytes = Buffer.byteLength(serializeGameState(state));
  let sequence = 0;
  function apply(command: Parameters<Clinic["apply"]>[0]) {
    const operationId = `b024.level5.${sequence++}`;
    state = gameReducer(state, { ...command, operationId } as GameCommand, context);
    expect(state.operationReceipts[operationId]?.status).toBe("applied");
  }
  const tick = () => apply({ type: "ADVANCE_TICK", advancedAtRealMs: integrationReviewTime(state, state.facilityTick + 1) });
  apply({ type: "SET_SIMULATION_SPEED", speed: 4 });
  apply({ type: "SET_PAUSED", paused: false });
  for (let minute = 0; minute < 36; minute++) tick();
  let fullBuilds = 0;
  const first = state.facilityTick, beforeCommands = sequence;
  for (let minute = 0; minute < 60; minute++) {
    withFacilityRouteGraphBuildObserverForTest(() => fullBuilds++, tick);
  }
  expect({ ticks: state.facilityTick - first, commands: sequence - beforeCommands, fullBuilds }).toEqual({
    ticks: 60, commands: 60, fullBuilds: 0,
  });
  expect([openingBytes, Buffer.byteLength(serializeGameState(state))]).toEqual([1_329_665, 1_348_001]);
});
