import { describe, expect, it } from "vitest";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint, getFacilityAccessValidation,
  findRouteFromDisplacedLocationToPoint, giftContactPath, pathServiceVisitorToOffscreenEndpoint,
  serializeGameState, validateDoorPlacement,
  type GameCommand, type GameState, type PlacedRoom, type RetailOperationState,
} from "../src";
import {
  activeShopper, actor, approvedGiftLane, blueprintTarget, checkoutMinutes, Clinic, context,
  deviceReopen, door, doorCells, evidenceReopen, fixtureAssert, formatThreeReopen, giftReceipts, inside, oldDoorId, getDefinition,
  publicExit, queuedShopper, remainingMinutes, retainedCompanion, room, samePoint, shopId, startStaffShopper, terminal,
  travelMinutes, trip, turnGiftPoint, westDoor, westDoorId, type GiftPhase,
} from "./b024-clinic.fixture";

function checkoutFacts(visit: RetailOperationState) {
  const { id, actorId, incomeLineId, status, quoteGross, quoteStockCost, roomUpgradeRevenue,
    createdAtFacilityTick, startedAtFacilityTick, purchaseEndsAtFacilityTick, completedAtFacilityTick,
    waitDeadlineFacilityTick, outletDurationMinutes, cancellationReason } = visit;
  return { id, actorId, incomeLineId, status, quoteGross, quoteStockCost, roomUpgradeRevenue,
    createdAtFacilityTick, startedAtFacilityTick, purchaseEndsAtFacilityTick, completedAtFacilityTick,
    waitDeadlineFacilityTick, outletDurationMinutes, cancellationReason, contact: visit.giftCheckout?.contactId };
}

function expectGiftPayment(state: GameState, original: RetailOperationState) {
  expect(giftReceipts(state).filter(row => row.actorId === original.actorId)).toEqual([expect.objectContaining({
    incomeLineId: original.incomeLineId, grossAmount: original.quoteGross, stockCost: original.quoteStockCost,
    netCashDelta: Math.round((original.quoteGross - original.quoteStockCost) * 100) / 100,
  })]);
}

function usedOpening(visit: RetailOperationState, cells: ReturnType<typeof doorCells>) {
  const traveled = visit.path.slice(0, visit.pathIndex + 1);
  return traveled.some((point, index) => samePoint(point, cells.inside) &&
    traveled.slice(index + 1).some(outside => samePoint(outside, cells.outside)));
}

function expectUnchangedPayment(before: GameState, after: GameState, original: RetailOperationState) {
  expect(after.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
  expect(after.learningHistories).toEqual(before.learningHistories);
  expect(after.cashCents).toBe(before.cashCents);
  expect(checkoutFacts(trip(after, original.actorId))).toEqual(checkoutFacts(original));
}

function checkPaidExit(
  original: RetailOperationState, state: GameState, from: PlacedRoom, openingId: string, nativeSegment: string,
  inboundMinutes = remainingMinutes(original),
) {
  const clinic = new Clinic(state, `paid-exit.${original.actorId}`);
  const to = room(state), cells = doorCells(door(state, openingId), to);
  const native = approvedGiftLane(from, to, nativeSegment);
  const alreadyPaid = giftReceipts(state).some(row => row.actorId === original.actorId);
  const gridWidth = context.balanceRelease.facility.gridWidth;
  const sidewalk = publicExit(state, cells.outside);
  const endpoint = alreadyPaid ? original.path.at(-1)! : {
    x: native.at(-1)!.x < gridWidth / 2 ? -2 : gridWidth + 1, y: sidewalk.at(-1)!.y,
  };
  const exit = pathServiceVisitorToOffscreenEndpoint(state, context, cells.outside, endpoint);
  expect(exit.at(-1)).toEqual(endpoint);
  // Native checkout, one transition into purchasing and the approved exit at the shipped speed.
  const contact = original.giftCheckout?.contactId;
  const queueAdvance = contact && contact !== "pay"
    ? travelMinutes(approvedGiftLane(from, to, nativeSegment, contact)) + travelMinutes(native) + 1 : 0;
  const inFlight = original.status === "walking_to_outlet" ? inboundMinutes : 0;
  const beforePayment = original.status === "leaving" ? 0 : queueAdvance + 1 + checkoutMinutes;
  const minutes = inFlight + beforePayment + travelMinutes([...native, ...exit]);
  let crossed = false;
  const initialCash = state.cashCents;
  const initialReceipts = giftReceipts(state);
  expect(clinic.command({ type: "SET_PAUSED", paused: false }),
    "The re-opened checkout can resume through its reachable door").toMatchObject({ status: "applied" });
  const done = clinic.advanceUntil(current => {
    const visit = trip(current, original.actorId);
    if (visit.status === "leaving" || visit.status === "completed") {
      crossed ||= usedOpening(visit, cells);
    }
    return terminal(visit);
  }, minutes);
  const settled = trip(clinic.state, original.actorId);
  expect.soft(done && settled.status === "completed",
    `By ${minutes} game minutes the same checkout must leave, got ${settled.status} at ${JSON.stringify(settled.location)} (${settled.resourceWaitReason ?? settled.cancellationReason ?? "no wait"})`).toBe(true);
  expect.soft(crossed, "The visited path crosses the legal opening to the public floor").toBe(true);
  expect.soft(actor(clinic.state, original.actorId)).toMatchObject({ lifecycle: "departed", location: null, activeRetailOperationId: null });
  expect.soft(settled.location).toEqual(endpoint);
  expectGiftPayment(clinic.state, original);
  const paid = giftReceipts(clinic.state).find(row => row.actorId === original.actorId)!;
  if (!alreadyPaid && original.purchaseEndsAtFacilityTick !== null) {
    expect(paid.completedAtFacilityTick).toBe(original.purchaseEndsAtFacilityTick);
  }
  const newCash = giftReceipts(clinic.state).slice(initialReceipts.length)
    .reduce((sum, receipt) => sum + Math.round(receipt.netCashDelta * 100), 0);
  expect(clinic.state.cashCents).toBe(initialCash + newCash);
  for (let minute = 0; minute < checkoutMinutes; minute++) clinic.tick();
  expect(giftReceipts(clinic.state).filter(row => row.actorId === original.actorId)).toEqual([paid]);
}

function expectTurn(before: GameState, after: GameState, original: RetailOperationState) {
  const from = room(before), to = room(after), carried = trip(after, original.actorId);
  expect(after).toMatchObject({ paused: true, facilityTick: before.facilityTick });
  expectUnchangedPayment(before, after, original);
  expect(samePoint(carried.location, turnGiftPoint(original.location, from, to))).toBe(true);
  if (original.actorKind === "retail_visitor") {
    expect(samePoint(actor(after, original.actorId)?.location, carried.location)).toBe(true);
  } else {
    expect(samePoint(after.employees.find(row => row.id === original.actorId)?.location, carried.location)).toBe(true);
  }
  const contact = original.giftCheckout?.contactId;
  if (contact) {
    const authored = approvedGiftLane(from, to, "S2", contact).at(-1);
    expect(samePoint(carried.path.at(-1), authored), "The identical reserved contact uses its exact turned authored point").toBe(true);
    if (original.status !== "walking_to_outlet") expect(samePoint(carried.location, authored)).toBe(true);
  } else {
    expect(carried.returnLocation).toEqual(original.returnLocation);
  }
  expect(carried.path[carried.pathIndex]).toEqual(carried.location);
  const previousDoor = doorCells(door(before, oldDoorId), from), replacement = doorCells(door(after, oldDoorId), to);
  expect(replacement).toEqual({
    inside: turnGiftPoint(previousDoor.inside, from, to), outside: turnGiftPoint(previousDoor.outside, from, to),
  });
  expect(getFacilityAccessValidation(after, context).valid).toBe(true);
}

async function checkReopenAndUndo(before: GameState, edit: ReturnType<typeof applyGameEvidenceCommand>, undoId: string) {
  const committed = serializeGameState(edit.state);
  let device: GameState | undefined;
  expect.soft(() => { device = deviceReopen(edit.state); },
    "Saving immediately after the accepted active Gift Shop edit must reopen through the device codec").not.toThrow();
  if (device) expect(serializeGameState(device) === committed, "Exact paused device payload").toBe(true);
  const account = await formatThreeReopen(edit.state);
  expect(account, "Exact paused format-3 payload").toEqual(edit.state);
  const undo = applyGameEvidenceBuildUndo(edit.checkpoint, before, undoId);
  const opening = serializeGameState(before);
  expect(serializeGameState(undo.state) === opening, "Exact device Undo bytes").toBe(true);
  if (device) expect(serializeGameState(deviceReopen(undo.state)) === opening, "The device Undo also reopens").toBe(true);
  expect(serializeGameState(evidenceReopen(undo.checkpoint)) === opening, "Exact evidence Undo").toBe(true);
  expect(await formatThreeReopen(undo.state), "Exact format-3 Undo").toEqual(before);
  return device ?? account;
}

describe("Case 4 — an active Gift Shop turn preserves the device save and checkout", () => {
  it.each([
    ["inside", 90], ["queued", 90], ["purchasing", 90], ["purchasing", 180], ["purchasing", 270],
  ] as const)("reopens and settles the %s shopper at %i degrees", async (phase, orientation) => {
    const clinic = phase === "queued" ? queuedShopper() : activeShopper(phase, "turns");
    clinic.pause();
    const before = deviceReopen(clinic.state), original = trip(before);
    if (phase === "queued") expect(original.giftCheckout?.contactId).toBe("queue1");
    let checkpoint = createGameEvidenceCheckpoint(before);
    const turns = orientation / 90;
    for (let turn = 1; turn <= turns; turn++) {
      const operationId = `b024.turn.${turn}`;
      const edit = applyGameEvidenceCommand(checkpoint, { type: "ROTATE_ROOM", operationId, roomId: shopId }, context);
      expect(edit.state.operationReceipts[operationId]?.status).toBe("applied");
      if (turn === turns) {
        expect(room(edit.state).orientation).toBe(orientation);
        expectTurn(before, edit.state, original);
        const stateBeforeLastTurn = evidenceReopen(checkpoint);
        const restored = await checkReopenAndUndo(stateBeforeLastTurn, edit, "b024.turn.undo");
        checkPaidExit(original, restored, room(before), oldDoorId, "S2");
      }
      checkpoint = edit.checkpoint;
    }
  });

  it("reopens an employee's paid return after Rotate without moving the outside return anchor or charging again", async () => {
    const { clinic, id } = startStaffShopper("turns");
    const accepted = trip(clinic.state, id);
    fixtureAssert(clinic.advanceUntil(state => trip(state, id).status === "returning",
      remainingMinutes(accepted) + 1 + checkoutMinutes), "Employee did not pay");
    clinic.pause();
    const before = deviceReopen(clinic.state), paid = trip(before, id);
    expectGiftPayment(before, paid);
    expect(inside(room(before), paid.location)).toBe(true);
    const command = { type: "ROTATE_ROOM", operationId: "b024.turn.staff", roomId: shopId } as const;
    const edit = applyGameEvidenceCommand(createGameEvidenceCheckpoint(before), command, context);
    expect(edit.state.operationReceipts[command.operationId]?.status).toBe("applied");
    expectTurn(before, edit.state, paid);
    const reopened = new Clinic(await checkReopenAndUndo(before, edit, "b024.turn.staff.undo"), "turned.employee");
    const home = paid.returnLocation!;
    const cells = doorCells(door(reopened.state, oldDoorId), room(reopened.state));
    const publicLeg = findRouteFromDisplacedLocationToPoint(reopened.state, context, cells.outside, home);
    expect(publicLeg.at(-1)).toEqual(home);
    const bound = travelMinutes([...approvedGiftLane(room(before), room(reopened.state), "S2"), ...publicLeg]);
    expect(reopened.command({ type: "SET_PAUSED", paused: false }),
      "The reopened employee can resume the paid return across the legal opening").toMatchObject({ status: "applied" });
    let crossed = false;
    const completed = reopened.advanceUntil(state => {
      const row = trip(state, id);
      crossed ||= usedOpening(row, cells);
      return terminal(row);
    }, bound);
    expect(completed, `The paid return must finish within ${bound} game minutes`).toBe(true);
    expect(crossed, "The employee walks through the turned opening").toBe(true);
    expect(trip(reopened.state, id)).toMatchObject({ id: paid.id, status: "completed", location: home });
    expect(reopened.state.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
    expect(reopened.state.cashCents).toBe(before.cashCents);
  });

  it("refuses a Gift Shop turn in Blueprint and preserves the checkout through reopen and settlement", async () => {
    const clinic = activeShopper("purchasing", "blueprint");
    clinic.pause();
    const before = deviceReopen(clinic.state), original = trip(before);
    const operationId = "b024.blueprint.turn";
    const plan: GameCommand = { type: "APPLY_REMODEL_PLAN", operationId, rooms: [{ roomId: shopId, ...blueprintTarget }] };
    const edit = applyGameEvidenceCommand(createGameEvidenceCheckpoint(before), plan, context);
    const { [operationId]: refusal, ...priorReceipts } = edit.state.operationReceipts;
    expect(refusal).toMatchObject({ status: "rejected", message: "Choose an approved furniture orientation for this room." });
    expect(serializeGameState({ ...edit.state, operationReceipts: priorReceipts }) === serializeGameState(before),
      "Only the refusal receipt changes when Blueprint rejects a fixed-template turn").toBe(true);
    const restored = deviceReopen(edit.state);
    expect(serializeGameState(restored) === serializeGameState(edit.state)).toBe(true);
    expect(await formatThreeReopen(edit.state)).toEqual(edit.state);
    checkPaidExit(original, restored, room(before), oldDoorId, "S2");
  });

  it("keeps the same-orientation Move and exact Undo working with an in-flight shopper", async () => {
    const clinic = activeShopper("inside", "turns");
    clinic.pause();
    const before = deviceReopen(clinic.state), original = trip(before);
    const operationId = "b024.translation";
    const edit = applyGameEvidenceCommand(createGameEvidenceCheckpoint(before), {
      type: "MOVE_ROOM", operationId, roomId: shopId, x: 32, y: 14,
    }, context);
    expect(edit.state.operationReceipts[operationId]?.status).toBe("applied");
    expectTurn(before, edit.state, original);
    const restored = await checkReopenAndUndo(before, edit, "b024.translation.undo");
    checkPaidExit(original, restored, room(before), oldDoorId, "S2");
  });
});

const sameWall = { type: "PLACE_DOOR", roomId: shopId, doorId: "b024.gift.south", side: "south", offset: 0 } as const;

function replaceOpening(clinic: Clinic, replacement: typeof westDoor | typeof sameWall, alternateFirst: boolean) {
  clinic.pause();
  const before = deviceReopen(clinic.state);
  clinic.state = before;
  const placement = validateDoorPlacement({
    id: replacement.doorId, roomId: replacement.roomId, side: replacement.side, offset: replacement.offset, exterior: false,
  }, before.rooms, before.doors, getDefinition, context.balanceRelease.facility.gridWidth,
  context.balanceRelease.facility.gridHeight, new Set(context.balanceRelease.facility.protectedRoomDefinitionIds));
  expect(placement.valid, "Fixture replacement has legal adjacent public floor").toBe(true);
  if (alternateFirst) clinic.apply(replacement);
  clinic.apply({ type: "REMOVE_DOOR", doorId: oldDoorId });
  if (!alternateFirst) {
    const closed = clinic.command({ type: "SET_PAUSED", paused: false });
    expect(closed).toMatchObject({ status: "rejected", message: expect.stringMatching(/Gift Shop.*reachable door/i) });
    expect(clinic.state).toMatchObject({ paused: true, facilityTick: before.facilityTick });
    clinic.apply(replacement);
  }
  expect(getFacilityAccessValidation(clinic.state, context).valid).toBe(true);
  expect(clinic.state).toMatchObject({ paused: true, facilityTick: before.facilityTick });
  return before;
}

describe("Case 2 — a repaired Gift Shop opening retains the accepted trip", () => {
  const phases: GiftPhase[] = ["threshold", "inside", "queued", "purchasing", "leaving"];
  it.each(phases.flatMap(phase => [["west alternate first", phase], ["west after removal", phase]] as const))(
    "%s with a %s shopper", (order, phase) => {
      const clinic = activeShopper(phase);
      const before = replaceOpening(clinic, westDoor, order === "west alternate first");
      const accepted = trip(before), repaired = deviceReopen(clinic.state);
      expectUnchangedPayment(before, repaired, accepted);
      expect(trip(repaired).location).toEqual(accepted.location);
      expect.soft(trip(repaired).giftCheckout?.doorId, "The live checkout follows the replacement opening").toBe(westDoorId);
      const contact = accepted.giftCheckout?.contactId;
      const legal = contact && giftContactPath(repaired, room(repaired), contact, accepted.location,
        target => findRouteFromDisplacedLocationToPoint(repaired, context, accepted.location, target));
      if (contact) expect(legal || null, "The replacement keeps a legal exact checkout contact").not.toBeNull();
      const inbound = legal ? travelMinutes(legal.path) : remainingMinutes(accepted);
      checkPaidExit(accepted, repaired, room(before), westDoorId, "WB", inbound);
    },
  );

  it("continues a paying visit through the new section of the same wall after reload", () => {
    const clinic = activeShopper("purchasing");
    const before = replaceOpening(clinic, sameWall, false);
    const repaired = deviceReopen(clinic.state), original = trip(before);
    expectUnchangedPayment(before, repaired, original);
    expect.soft(trip(repaired).giftCheckout?.doorId).toBe(sameWall.doorId);
    checkPaidExit(original, repaired, room(before), sameWall.doorId, "S1");
  });

  it.each(["queued", "returning"] as const)("keeps the employee's %s Gift trip and exact Front Desk return", phase => {
    const { clinic, id } = startStaffShopper();
    const first = trip(clinic.state, id);
    fixtureAssert(clinic.advanceUntil(state => trip(state, id).status === phase, remainingMinutes(first) + 1 + checkoutMinutes),
      `Employee never reached ${phase}`);
    const before = replaceOpening(clinic, westDoor, false);
    const accepted = trip(before, id), repaired = new Clinic(deviceReopen(clinic.state), `staff.${phase}`);
    expectUnchangedPayment(before, repaired.state, accepted);
    expect(trip(repaired.state, id).location).toEqual(accepted.location);
    expect.soft(trip(repaired.state, id).giftCheckout?.doorId).toBe(westDoorId);
    const cells = doorCells(door(repaired.state, westDoorId), room(repaired.state));
    const home = accepted.returnLocation!;
    const publicLeg = findRouteFromDisplacedLocationToPoint(repaired.state, context, cells.outside, home);
    expect(publicLeg.at(-1)).toEqual(home);
    const minutes = 1 + checkoutMinutes + travelMinutes([...approvedGiftLane(room(before), room(repaired.state), "WB"), ...publicLeg]);
    repaired.play();
    let crossed = false;
    const done = repaired.advanceUntil(state => {
      const row = trip(state, id);
      if (row.status === "returning" || row.status === "completed") crossed ||= usedOpening(row, cells);
      return terminal(row);
    }, minutes);
    expect(done, `The employee must settle and return within ${minutes} minutes`).toBe(true);
    const settled = trip(repaired.state, id);
    expect(settled).toMatchObject({ id: accepted.id, status: "completed", location: home, cancellationReason: null });
    expect(crossed, "The employee walks out through the replacement opening").toBe(true);
    expectGiftPayment(repaired.state, accepted);
    expect(repaired.state.employees.find(row => row.id === id)?.location).toEqual(home);
  });

  it.each(["shopper", "unpaired companion"] as const)("refuses to remove the live opening used by the %s", kind => {
    const clinic = kind === "shopper" ? activeShopper("inside") : retainedCompanion({ x: 35, y: 20 }).clinic;
    if (clinic.state.paused) clinic.play();
    const before = clinic.state;
    const result = clinic.command({ type: "REMOVE_DOOR", doorId: oldDoorId });
    expect(result.status, `Running removal returned ${result.status}: ${result.message}`).toBe("rejected");
    expect(clinic.state.doors).toEqual(before.doors);
    expect(clinic.state).toMatchObject({ facilityTick: before.facilityTick, paused: false });
    expect(clinic.state.retailExternalActors).toEqual(before.retailExternalActors);
    expect(clinic.state.retailOperations).toEqual(before.retailOperations);
  });
});
