import { APPROVED_LEVEL5_SUPPORT_ROUTES, LEVEL_FIVE_GIFT_RETAIL } from "@gamify-surgery/balance-config";
import { expect, it } from "vitest";
import {
  actor, addShopper, atPaidDischarge, beginEndoscopy, checkoutMinutes, companion, crossingStarts,
  dischargeShopId, giftClinic, giftReceipts, inside, northDoor, paidDischargeClinic, publicExit, room,
  samePoint, serviceExitBound, servicePreparationMinutes, serviceVisitor, shoppingBudget, southCorridor, terminal,
  travelMinutes, travelRate, trip, westDoor,
} from "./b024-clinic.fixture";
import { giftNativeExitPath, type GameState, type GridPoint, type RetailOperationState } from "../src";

const aisleWait = "Waiting for the Gift Shop aisle";

function boughtOnce(state: GameState, accepted: readonly RetailOperationState[], cash: number) {
  const receipts = giftReceipts(state);
  expect(receipts.map(receipt => receipt.actorId)).toEqual(accepted.map(visit => visit.actorId));
  expect(new Set(receipts.map(receipt => receipt.transactionKey)).size).toBe(accepted.length);
  for (const [index, visit] of accepted.entries()) {
    expect(receipts[index]).toMatchObject({ grossAmount: visit.quoteGross, stockCost: visit.quoteStockCost });
    expect(trip(state, visit.actorId)).toMatchObject({ id: visit.id, status: "completed", cancellationReason: null });
    expect(actor(state, visit.actorId)).toMatchObject({ lifecycle: "departed", location: null, activeRetailOperationId: null });
  }
  expect(state.cashCents).toBe(cash + receipts.reduce((sum, receipt) => sum + Math.round(receipt.netCashDelta * 100), 0));
}

function threeArrivals(starts: readonly GridPoint[], extraDoors = false) {
  const clinic = giftClinic(extraDoors ? "turns" : "west");
  if (extraDoors) {
    clinic.apply(westDoor);
    clinic.apply(northDoor);
  }
  clinic.play();
  const cash = clinic.state.cashCents;
  const accepted = starts.map((point, index) => addShopper(clinic, `b025.arrival.${index}`, point));
  expect(accepted.map(visit => visit.giftCheckout?.contactId)).toEqual(["pay", "queue1", "queue2"]);
  const minutes = shoppingBudget(clinic.state, accepted);
  expect(clinic.advanceUntil(state => accepted.every(visit => terminal(trip(state, visit.actorId))), minutes)).toBe(true);
  return { state: clinic.state, accepted, cash };
}

it.each(crossingStarts)("Case 5 control: a solo shopper from $x,$y buys once and reaches the sidewalk", origin => {
  const clinic = giftClinic();
  clinic.play();
  const cash = clinic.state.cashCents, accepted = [addShopper(clinic, "b025.solo", origin)];
  const opening = clinic.state.facilityTick, minutes = shoppingBudget(clinic.state, accepted);
  expect(clinic.advanceUntil(state => terminal(trip(state, accepted[0]!.actorId)), minutes)).toBe(true);
  expect(clinic.state.facilityTick - opening).toBeLessThanOrEqual(minutes);
  boughtOnce(clinic.state, accepted, cash);
});

it("Case 5: two opposite aisle claims move through legal points and settle in admission order", () => {
  const clinic = giftClinic();
  const placed = room(clinic.state);
  const knots = APPROVED_LEVEL5_SUPPORT_ROUTES["room.gift_shop"].flatMap(route =>
    route.logicalPath.map(([x, y]) => ({ x: placed.x + x!, y: placed.y + y! })));
  const usesApprovedFloor = (point: GridPoint) => !inside(placed, point) ||
    knots.some(knot => samePoint(knot, point));
  clinic.play();
  const cash = clinic.state.cashCents;
  const accepted = crossingStarts.map((point, index) => addShopper(clinic, `b025.crossing.${index}`, point));
  expect(accepted.map(visit => visit.giftCheckout?.contactId)).toEqual(["pay", "queue1"]);
  expect(accepted.map(visit => visit.location)).toEqual(crossingStarts);
  const minutes = shoppingBudget(clinic.state, accepted);
  let previous = accepted;
  const moved = new Set<string>();
  const completed = clinic.advanceUntil(state => {
    const current = accepted.map(visit => trip(state, visit.actorId));
    const live = current.filter(visit => !terminal(visit) && inside(placed, visit.location));
    if (live.length === 2) expect(samePoint(live[0]!.location, live[1]!.location), "Two live aisle occupants must stay distinct").toBe(false);
    for (let index = 0; index < current.length; index++) {
      const visit = current[index]!, prior = previous[index]!, peer = current[1 - index]!, priorPeer = previous[1 - index]!;
      if (samePoint(visit.location, prior.location)) continue;
      moved.add(visit.actorId);
      expect(visit.path[visit.pathIndex]).toEqual(visit.location);
      const consumed = visit.path.slice(Math.max(0, visit.pathIndex - travelRate + 1), visit.pathIndex + 1);
      expect(consumed.every(usesApprovedFloor), "A yielded step stays on approved shop floor").toBe(true);
      const occupied = !terminal(peer) && inside(placed, peer.location) && samePoint(peer.location, priorPeer.location);
      if (occupied) {
        expect(consumed.some(point => samePoint(point, peer.location)), "Movement must not consume an occupied next point").toBe(false);
      }
    }
    previous = current;
    return current.every(terminal);
  }, minutes);
  const last = accepted.map(visit => {
    const row = trip(clinic.state, visit.actorId);
    return { id: row.actorId, location: row.location, status: row.status, wait: row.resourceWaitReason };
  });
  expect.soft(completed, `${minutes} minutes after both accepted: ${JSON.stringify(last)}`).toBe(true);
  expect.soft([...moved].sort()).toEqual(accepted.map(visit => visit.actorId));
  boughtOnce(clinic.state, accepted, cash);
});

it("Case 5 control: three normal arrivals from the corridor retain all three places and FIFO receipts", () => {
  const { state, accepted, cash } = threeArrivals([southCorridor, southCorridor, southCorridor]);
  boughtOnce(state, accepted, cash);
});

it("Case 5 control: independent arrivals retain the existing queue deadline", () => {
  const { state, accepted } = threeArrivals([{ x: 33, y: 19 }, { x: 35, y: 17 }, southCorridor], true);
  expect(giftReceipts(state)).toHaveLength(2);
  const declined = accepted.map(row => trip(state, row.actorId)).find(visit => visit.cancellationReason);
  expect(declined?.cancellationReason).toBe("The Gift Shop queue took longer than 10 minutes.");
  for (const visit of accepted) expect(actor(state, visit.actorId)?.lifecycle).toBe("departed");
});

it("Case 5: two real paid service visitors clear the counter while a new checkout settles", () => {
  const { clinic, id: first } = paidDischargeClinic();
  const second = beginEndoscopy(clinic);
  expect(clinic.advanceUntil(state => atPaidDischarge(state, second), servicePreparationMinutes(clinic.state))).toBe(true);
  const settledSales = [...clinic.state.serviceIncomeReceipts];
  expect(settledSales.map(receipt => receipt.incomeLineId)).toEqual([
    "income.endoscopy", LEVEL_FIVE_GIFT_RETAIL.normalIncomeLineId, "income.endoscopy", LEVEL_FIVE_GIFT_RETAIL.premiumIncomeLineId,
  ]);
  const exitBudget = serviceExitBound(clinic.state, second).minutes, paidTick = clinic.state.facilityTick;
  const initial = clinic.state, fresh = addShopper(clinic, "b025.fresh.after.service", { x: 37, y: 23 });
  const shop = room(clinic.state, dischargeShopId);
  const pay = serviceVisitor(initial, second).location!;
  const exit = giftNativeExitPath(clinic.state, shop, pay, outside => publicExit(clinic.state, outside));
  expect(exit.length).toBeGreaterThan(1);
  const freshBound = travelMinutes(exit) + Math.max(1, travelMinutes(fresh.path)) + 1 + checkoutMinutes;
  const paidAt = [first, second].map(id => serviceVisitor(clinic.state, id).visitorTravel!.offscreenEndpoint);
  const left = clinic.advanceUntil(state => {
    const checkout = trip(state, fresh.actorId);
    expect(checkout.resourceWaitReason === aisleWait && checkout.location.x === pay.x && checkout.location.y === pay.y,
      "A settled service visit has no live checkout reservation").toBe(false);
    return terminal(checkout);
  }, freshBound);
  expect(left && trip(clinic.state, fresh.actorId).status === "completed").toBe(true);
  clinic.advanceUntil(state => [first, second].every(id =>
    serviceVisitor(state, id).status === "completed" && !companion(state, id)?.location),
  Math.max(0, paidTick + exitBudget - clinic.state.facilityTick));
  expect(clinic.state.serviceIncomeReceipts.slice(0, settledSales.length)).toEqual(settledSales);
  expect(giftReceipts(clinic.state).map(receipt => receipt.actorId).filter(id => id === fresh.actorId)).toEqual([fresh.actorId]);
  for (const [index, id] of [first, second].entries()) {
    const visitor = serviceVisitor(clinic.state, id);
    expect.soft(visitor, `The real paid visitor ${id} must clear the counter`).toMatchObject({
      status: "completed", location: null, visitorTravel: { offscreenEndpoint: paidAt[index] },
    });
    expect.soft(companion(clinic.state, id)?.location ?? null).toBeNull();
  }
});
