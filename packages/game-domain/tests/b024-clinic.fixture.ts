import { APPROVED_LEVEL5_SUPPORT_ROUTES, LEVEL_FIVE_GIFT_RETAIL, getServiceIncomeLine } from "@gamify-surgery/balance-config";
import {
  createGameEvidenceCheckpoint, deserializeGameState, exportGameEvidence, findRouteFromDisplacedLocationOffscreen,
  findLevelFiveSupportExitPath, findRouteFromDisplacedLocationToPoint, gameReducer, getDoorCells,
  getFacilityAccessValidation, getLevelFiveSupportTarget, getRoomDefinition, getRotatedFootprint,
  giftContactPath, giftNativeExitPath, importGameEvidence, pathServiceVisitorToOffscreenEndpoint,
  isEmployeeOperational, PROTOTYPE_DOMAIN_CONTEXT, serializeGameState,
  type DoorState, type GameCommand, type GameState, type GridPoint, type PlacedRoom, type RetailOperationState,
} from "@gamify-surgery/game-domain";
import { addGiftQaVisitor } from "../../../tests/fixtures/level-five-gift-retail";
import { createLevelFiveStateQaState } from "../../../tests/fixtures/level-five-state";
import { periopFlowFixture } from "./periop-nurse-flow-fixture";
import { encodeCloudSnapshot, loadCloudSnapshot } from "../../../apps/player/src/session/cloud/snapshotCodec";
import { decompressCloudText } from "../../../apps/player/src/session/cloud/codecCompression";

export const context = PROTOTYPE_DOMAIN_CONTEXT;
export const getDefinition = (id: string) => getRoomDefinition(id, context);
export const travelRate = context.balanceRelease.facility.characterTravelTilesPerTick;
export const giftLine = LEVEL_FIVE_GIFT_RETAIL.normalIncomeLineId;
export const checkoutMinutes = LEVEL_FIVE_GIFT_RETAIL.checkoutMinutes;
export const shopId = "room.qa.level5.gift";
export const dischargeShopId = "b024.discharge.gift";
export const oldDoorId = "door.room.qa.level5.gift";
export const westDoorId = "b024.gift.west";
export const northDoorId = "b024.gift.north";
export const blueprintTarget = { x: 38, y: 14, orientation: 90 } as const;
export const shopperId = "b024.shopper";
export const blockedExit = "Waiting for a connected exit route";
export const crossingStarts = [{ x: 35.65, y: 19.6 }, { x: 34.9, y: 19.6 }] as const;
export const southCorridor = { x: 35, y: 21 };
const never = Number.MAX_SAFE_INTEGER;
type Input = { [K in GameCommand["type"]]: Omit<Extract<GameCommand, { type: K }>, "operationId"> }[GameCommand["type"]];

export function fixtureAssert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function quiet(state: GameState) {
  state.nextRoutineArrivalTick = state.nextFinancialPostingTick = state.nextEmployeeDiscussionTick =
    state.nextExternalRetailOpportunityTick = never;
  state.serviceAppointmentsEnabled = false;
  state.retailNextOpportunityTicks = Object.fromEntries(
    ["founder:founder", ...state.employees.map(employee => `employee:${employee.id}`)].map(id => [id, never]),
  );
  if (state.giftRetailDemand) state.giftRetailDemand.nextOpportunityAtFacilityTick = never;
  return state;
}

export class Clinic {
  private sequence = 0;

  constructor(public state: GameState, private readonly label: string) {}

  command(input: Input) {
    const operationId = `b024.${this.label}.${this.sequence++}`;
    this.state = gameReducer(this.state, { ...input, operationId } as GameCommand, context);
    return this.state.operationReceipts[operationId]!;
  }

  apply(input: Input) {
    const receipt = this.command(input);
    fixtureAssert(receipt?.status === "applied", `${input.type} in ${this.label}: ${receipt?.message}`);
    return receipt;
  }

  play() { this.apply({ type: "SET_PAUSED", paused: false }); }
  pause() { this.apply({ type: "SET_PAUSED", paused: true }); }
  tick() { this.apply({ type: "ADVANCE_TICK", advancedAtRealMs: 0 }); }

  advanceUntil(predicate: (state: GameState) => boolean, minutes: number): boolean {
    for (let minute = 0; minute < minutes && !predicate(this.state); minute++) this.tick();
    return predicate(this.state);
  }
}

export const deviceReopen = (state: GameState) => deserializeGameState(serializeGameState(state), context);
export function evidenceReopen(checkpoint: ReturnType<typeof createGameEvidenceCheckpoint>) {
  return importGameEvidence(JSON.parse(JSON.stringify(checkpoint.snapshot)), JSON.parse(JSON.stringify(exportGameEvidence(checkpoint))));
}

export async function formatThreeReopen(state: GameState) {
  const campaign = {
    campaignId: state.campaignId, name: "Synthetic departure clinic", status: "resumable" as const,
    createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: state.createdAtRealMs,
    tutorial: { guidance: null, introDismissed: true, dailyRoutineTipAcknowledgments: [], dailyRoutinePause: false },
  };
  const lineage = { branchId: "b024.synthetic", sequence: 1, parents: [] };
  const { snapshot } = await encodeCloudSnapshot({ state, campaign, lineage });
  fixtureAssert(JSON.parse(await decompressCloudText(snapshot)).cloudFormatVersion === 3, "Expected a format-3 export");
  const opened = await loadCloudSnapshot({ snapshot, revision: "1", expectedRevision: "1",
    expectedCampaignId: state.campaignId, lineage });
  return opened.state;
}

export function room(state: GameState, id = shopId) {
  const placed = state.rooms.find(row => row.id === id);
  fixtureAssert(placed, `Missing fixture room ${id}`);
  return placed;
}

export function door(state: GameState, id: string) {
  const placed = state.doors.find(row => row.id === id);
  fixtureAssert(placed, `Missing fixture opening ${id}`);
  return placed;
}

export function doorCells(opening: DoorState, placed: PlacedRoom) {
  const cells = getDoorCells(opening, placed, getRoomDefinition(placed.roomDefinitionId, context)!);
  fixtureAssert(cells, `Missing legal wall cell for fixture door ${opening.id}`);
  return cells;
}

export function samePoint(a: GridPoint | null | undefined, b: GridPoint | null | undefined) {
  return !!a && !!b && Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6;
}

export function inside(placed: PlacedRoom, point: GridPoint | null) {
  const { width, height } = getRotatedFootprint(getRoomDefinition(placed.roomDefinitionId, context)!, placed.orientation);
  return !!point && point.x >= placed.x - 0.5 && point.x < placed.x + width - 0.5 &&
    point.y >= placed.y - 0.5 && point.y < placed.y + height - 0.5;
}

export function giftClinic(extra: "west" | "turns" | "blueprint" = "west") {
  const clinic = new Clinic(quiet(createLevelFiveStateQaState("gift")), `shop.${extra}`);
  clinic.pause();
  const west = [[33, 20], [33, 19], [33, 18]];
  const northAndEast = [[33, 17], [34, 17], [35, 17], [36, 17], [37, 20], [37, 19]];
  const blueprint = [[33, 17], [33, 16], [33, 15], [34, 15], [35, 15], [36, 15], [37, 15]];
  for (const [x, y] of [...west, ...(extra === "turns" ? northAndEast : extra === "blueprint" ? blueprint : [])]) {
    if (clinic.state.rooms.some(placed => inside(placed, { x: x!, y: y! }))) continue;
    const id = `b024.hall.${x}.${y}`;
    clinic.apply({ type: "PLACE_ROOM", roomId: id, roomDefinitionId: "room.hallway", x: x!, y: y! });
  }
  fixtureAssert(getFacilityAccessValidation(clinic.state, context).valid, "Gift clinic needs reachable access");
  return clinic;
}

export const westDoor = { type: "PLACE_DOOR", roomId: shopId, doorId: westDoorId, side: "west", offset: 1 } as const;
export const northDoor = { type: "PLACE_DOOR", roomId: shopId, doorId: northDoorId, side: "north", offset: 1 } as const;

export function addShopper(clinic: Clinic, id = shopperId, point = southCorridor) {
  addGiftQaVisitor(clinic.state, id, true, point);
  clinic.apply({ type: "START_RETAIL_PURCHASE", actorKind: "retail_visitor", actorId: id, incomeLineId: giftLine });
  return trip(clinic.state, id);
}

export function trip(state: GameState, actorId = shopperId) {
  const visit = state.retailOperations.find(row => row.actorId === actorId && row.incomeLineId === giftLine);
  fixtureAssert(visit, `Missing accepted Gift Shop visit for ${actorId}`);
  return visit;
}

export const actor = (state: GameState, id = shopperId) => state.retailExternalActors.find(row => row.id === id);
export const terminal = (visit: RetailOperationState) => ["completed", "cancelled", "abandoned"].includes(visit.status);
export const giftReceipts = (state: GameState) => state.serviceIncomeReceipts.filter(row => row.incomeLineId === giftLine);
export const travelMinutes = (points: readonly GridPoint[]) => Math.ceil(Math.max(0, points.length - 1) / travelRate);
export const remainingMinutes = (visit: RetailOperationState) => travelMinutes(visit.path.slice(visit.pathIndex));

export function turnGiftPoint(point: GridPoint, from: PlacedRoom, to: PlacedRoom): GridPoint {
  const x = point.x - from.x, y = point.y - from.y;
  // Map a contact around the centre of the shipped 3-by-3 shop, in tile-centre coordinates.
  switch ((to.orientation - from.orientation + 360) % 360) {
    case 90: return { x: to.x + 2 - y, y: to.y + x };
    case 180: return { x: to.x + 2 - x, y: to.y + 2 - y };
    case 270: return { x: to.x + y, y: to.y + 2 - x };
    default: return { x: to.x + x, y: to.y + y };
  }
}

export function approvedGiftLane(from: PlacedRoom, to: PlacedRoom, segment: string, contactId = "pay") {
  const route = APPROVED_LEVEL5_SUPPORT_ROUTES["room.gift_shop"].find(row =>
    row.doorSegment === segment && row.targetId === contactId);
  fixtureAssert(route, `No approved Gift route ${segment}/${contactId}`);
  return route.logicalPath.map(([x, y]) => turnGiftPoint({ x: from.x + x!, y: from.y + y! }, from, to));
}

export function publicExit(state: GameState, point: GridPoint) {
  const path = findRouteFromDisplacedLocationOffscreen(state, context, point);
  fixtureAssert(path.length > 1, `No public exit from ${point.x},${point.y}`);
  return path;
}

export function shoppingBudget(state: GameState, visits: readonly RetailOperationState[]) {
  const placed = room(state), pay = approvedGiftLane(placed, placed, "S2").at(-1)!;
  const departure = giftNativeExitPath(state, placed, pay, outside => publicExit(state, outside));
  fixtureAssert(departure.length > 1, "The native pay contact needs its legal sidewalk route");
  // Give each shopper its real inbound and outbound legs serially. A queued
  // reservation can also consume the authored connection from queue to pay.
  return visits.reduce((sum, visit) => {
    const contact = visit.giftCheckout?.contactId;
    const queuePoint = contact && contact !== "pay" ? approvedGiftLane(placed, placed, "S2", contact).at(-1) : null;
    const transfer = queuePoint ? giftContactPath(state, placed, "pay", queuePoint, goal =>
      findRouteFromDisplacedLocationToPoint(state, context, queuePoint, goal)) : null;
    if (queuePoint) fixtureAssert(transfer, "The normal queue must have a route to pay");
    const queueMinutes = transfer ? 1 + travelMinutes(transfer.path) : 0;
    return sum + Math.max(1, remainingMinutes(visit)) + queueMinutes + 1 + checkoutMinutes + travelMinutes(departure);
  }, 0);
}

export type GiftPhase = "threshold" | "inside" | "queued" | "purchasing" | "leaving";
export function activeShopper(phase: GiftPhase, extra: "west" | "turns" | "blueprint" = "west") {
  const clinic = giftClinic(extra);
  clinic.play();
  const accepted = addShopper(clinic);
  const ready = clinic.advanceUntil(state => {
    const visit = trip(state);
    if (phase === "threshold") return visit.status === "walking_to_outlet" && samePoint(visit.location, doorCells(door(state, oldDoorId), room(state)).outside);
    if (phase === "inside") return visit.status === "walking_to_outlet" && inside(room(state), visit.location) && visit.pathIndex < visit.path.length - 1;
    return visit.status === phase;
  }, remainingMinutes(accepted) + 1 + checkoutMinutes);
  fixtureAssert(ready, `Checkout did not reach fixture phase ${phase}`);
  return clinic;
}

export function queuedShopper() {
  const clinic = giftClinic("turns");
  clinic.play();
  const first = addShopper(clinic, "b024.shopper.first");
  const second = addShopper(clinic);
  fixtureAssert(second.giftCheckout?.contactId === "queue1", "Second accepted shopper must own queue1");
  const exit = publicExit(clinic.state, southCorridor);
  fixtureAssert(clinic.advanceUntil(state => trip(state).status === "queued",
    remainingMinutes(first) + remainingMinutes(second) + checkoutMinutes + travelMinutes(exit) + 1),
  "Second shopper did not reach its native queue point");
  return clinic;
}

export function startStaffShopper(extra: "west" | "turns" = "west") {
  const clinic = giftClinic(extra);
  const employee = clinic.state.employees.find(row => row.staffRoleDefinitionId === "staff.receptionist");
  fixtureAssert(employee, "Gift clinic needs its real receptionist");
  const id = employee.id;
  clinic.play();
  fixtureAssert(clinic.advanceUntil(state => isEmployeeOperational(state, id, context),
    travelMinutes(employee.path) + context.balanceRelease.facility.gridWidth),
  "Receptionist did not reach the Front Desk");
  clinic.apply({ type: "START_RETAIL_PURCHASE", actorKind: "employee", actorId: id, incomeLineId: giftLine });
  return { clinic, id };
}

export function dischargeClinic(withShop: boolean) {
  const clinic = new Clinic(quiet(periopFlowFixture(2).state), withShop ? "discharge.gift" : "discharge.control");
  clinic.state.campaignSeed = "b024.real.discharge.3";
  clinic.state.facilityLevel = 5;
  // Retain one actual review from the synthetic integration clinic so the
  // unchanged learning assertion covers a real FSRS card and review.
  const donor = createLevelFiveStateQaState("integration-running");
  const review = Object.entries(donor.learningHistories).find(([, history]) => history.reviews.length > 0);
  fixtureAssert(review, "The synthetic donor needs a reviewed FSRS card");
  clinic.state.learningHistories = { [review[0]]: structuredClone(review[1]) };
  clinic.state.giftRetailDemand = { version: "gift-retail-demand.v1", nextOpportunityAtFacilityTick: never, opportunitySequence: 0 };
  if (withShop) {
    clinic.pause();
    clinic.apply({ type: "PLACE_ROOM", roomId: dischargeShopId, roomDefinitionId: "room.gift_shop", x: 38, y: 22 });
    clinic.apply({ type: "PLACE_DOOR", doorId: "b024.discharge.original", roomId: dischargeShopId, side: "west", offset: 1 });
    clinic.play();
  }
  return clinic;
}

export function beginEndoscopy(clinic: Clinic) {
  const id = `service-operation.${clinic.state.serviceOperationSequence}`;
  clinic.apply({ type: "START_SERVICE_OPERATION", incomeLineId: "income.endoscopy", actorKind: "visitor" });
  fixtureAssert(clinic.state.serviceOperations.some(row => row.id === id), "Missing accepted Endoscopy");
  return id;
}

export function serviceVisitor(state: GameState, id: string) {
  const visit = state.serviceOperations.find(row => row.id === id);
  fixtureAssert(visit, `Missing service visitor ${id}`);
  return visit;
}

export const companion = (state: GameState, id: string) => state.retailExternalActors.find(row =>
  row.linkedServiceOperationId === id && row.kind === "companion");

export function servicePreparationMinutes(state: GameState) {
  const service = getServiceIncomeLine("income.endoscopy");
  fixtureAssert(service?.operation, "Missing shipped Endoscopy service");
  // The authored visit has an inbound, Peri-op, procedure, recovery and
  // discharge leg. Each simple route is shorter than the fixture's floor plus sidewalk.
  const { gridWidth, gridHeight } = context.balanceRelease.facility;
  const floorTiles = state.rooms.reduce((sum, placed) => {
    const size = getRotatedFootprint(getRoomDefinition(placed.roomDefinitionId, context)!, placed.orientation);
    return sum + size.width * size.height;
  }, 0);
  const serviceMinutes = service.operation.phases.reduce((sum, phase) => sum + phase.durationMinutes, 0);
  return serviceMinutes + 5 * Math.ceil((floorTiles + gridWidth + gridHeight) / travelRate) + checkoutMinutes;
}

export function atPaidDischarge(state: GameState, id: string) {
  const visit = serviceVisitor(state, id);
  return visit.departureItinerary?.status === "completed" && visit.status === "leaving" &&
    state.serviceIncomeReceipts.some(row => row.actorId === visit.actorId &&
      row.incomeLineId === visit.departureItinerary?.retailIncomeLineId &&
      (row.incomeLineId === giftLine || row.incomeLineId === LEVEL_FIVE_GIFT_RETAIL.premiumIncomeLineId));
}

export function paidDischargeClinic() {
  const clinic = dischargeClinic(true);
  const id = beginEndoscopy(clinic);
  fixtureAssert(clinic.advanceUntil(state => atPaidDischarge(state, id), servicePreparationMinutes(clinic.state)),
    "Real Endoscopy visitor did not complete its checkout");
  return { clinic, id };
}

export function serviceExitBound(state: GameState, id: string) {
  const visit = serviceVisitor(state, id), paired = companion(state, id);
  fixtureAssert(visit.location && visit.visitorTravel && paired?.location, "Missing frozen visitor endpoint or companion");
  const endpoint = visit.visitorTravel.offscreenEndpoint;
  const from = visit.location;
  const native = giftNativeExitPath(state, room(state, dischargeShopId), from,
    outside => pathServiceVisitorToOffscreenEndpoint(state, context, outside, endpoint));
  const primary = native.length > 1 ? native : pathServiceVisitorToOffscreenEndpoint(state, context, from, endpoint);
  const unpaired = publicExit(state, paired.location);
  fixtureAssert(primary.length > 1 && samePoint(primary[0], from) && samePoint(primary.at(-1), endpoint),
    "The exact paid contact must have an approved route to its own frozen sidewalk endpoint");
  // Even if the companion waits until the primary clears, it still owns a
  // complete exit. Include both rounded legs and the discharge handoff tick.
  return { primary, unpaired, endpoint, minutes: travelMinutes(primary) + travelMinutes(unpaired) + 1 };
}

export function retainedCompanion(location: GridPoint) {
  const clinic = giftClinic();
  const id = "b024.retained.companion";
  addGiftQaVisitor(clinic.state, id, false, location).kind = "companion";
  clinic.state.retailNextOpportunityTicks[`companion:${id}`] = never;
  return { clinic, id };
}

export function disconnectedRetainedCompanion() {
  const { clinic, id } = retainedCompanion({ x: 35, y: 20 });
  clinic.apply({ type: "REMOVE_DOOR", doorId: oldDoorId });
  // A legacy save could retain a running state after a topology edit. Load
  // that checkpoint without exercising today's live Remove safety control.
  clinic.state = deviceReopen({ ...clinic.state, paused: false });
  return { clinic, id };
}

export function retainedGardenCompanion() {
  const clinic = giftClinic();
  const garden = clinic.state.rooms.find(placed => placed.roomDefinitionId === "room.indoor_garden")!;
  const entrance = clinic.state.doors.find(row => row.exterior)!;
  const front = doorCells(entrance, room(clinic.state, entrance.roomId));
  for (const route of APPROVED_LEVEL5_SUPPORT_ROUTES["room.indoor_garden"]) {
    const bench = getLevelFiveSupportTarget(garden, route.targetId);
    if (!bench || (Number.isInteger(bench.x) && Number.isInteger(bench.y))) continue;
    const approach = findLevelFiveSupportExitPath(clinic.state, garden, bench, front.inside, context);
    if (approach.length < 2) continue;
    const sidewalk = publicExit(clinic.state, front.outside);
    // The retained unpaired companion's published departure walks one knot per minute.
    return { ...retainedCompanion(bench), bench, approach, minutes: approach.length + sidewalk.length };
  }
  throw new Error("No approved native Garden bench to Front Desk approach");
}
