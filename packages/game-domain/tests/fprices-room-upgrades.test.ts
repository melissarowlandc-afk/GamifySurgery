/// <reference lib="dom" />
import { expect, it, vi } from "vitest";
import { createFreshProfile, loadPrototypeProfile, PROTOTYPE_PROFILE_KEY } from "../../../apps/player/src/session/prototypeStorage";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint, createInitialGameState, deserializeGameState,
  gameReducer, getNextRoomUpgradeCost, getRoomResaleValue, importGameEvidence, PROTOTYPE_DOMAIN_CONTEXT as context, serializeGameState,
  type DomainContext, type GameCommand, type GameState, type RoomUpgradeLevel,
} from "../src";

const roomId = "fprices.room";
const employeeId = "fprices.trained";
const bathroom = "room.bathroom";
const bathroomConstruction = 225;
const roomResalePercent = 25;
const release66 = {
  "room.examination": [90, 140, 250, 420],
  "room.executive_office": [500, 750, 1320, 2100],
  [bathroom]: [70, 110, 205, 350],
} as const;
const multipliers = [1, 1, 3, 5] as const;
const bathroomPrices = release66[bathroom].map((price, index) => price * multipliers[index]!);

// Exercise the balance change in isolation so the legacy and mixed refund
// tests catch a refund calculated from the new catalog even on release 66.
const repriced: DomainContext = {
  ...context,
  balanceRelease: {
    ...context.balanceRelease,
    facility: {
      ...context.balanceRelease.facility,
      roomDefinitions: context.balanceRelease.facility.roomDefinitions.map(definition =>
        definition.id === bathroom ? { ...definition, upgradeCosts: bathroomPrices } : definition),
    },
  },
};

const room = (state: GameState) => state.rooms.find(entry => entry.id === roomId)!;
const fund = (state: GameState, cashCents: number) => ({ ...state, cashCents, cash: cashCents / 100 });

function applied(state: GameState, command: GameCommand, rules = context) {
  const next = gameReducer(state, command, rules);
  const receipt = next.operationReceipts[command.operationId];
  expect(receipt?.status, receipt?.message).toBe("applied");
  return next;
}

function buildRoom(roomDefinitionId: keyof typeof release66 = bathroom) {
  const initial = createInitialGameState(undefined, { campaignId: "public.fprices.room", campaignSeed: "fprices.room", createdAtRealMs: 0 });
  const opening: GameState = { ...fund(initial, 5_000_000), paused: true, facilityLevel: 5, encounters: {}, openChartEncounterId: null };
  return applied(opening, { type: "PLACE_ROOM", roomId, roomDefinitionId, x: 29, y: 24, orientation: 0, operationId: "fprices.build" });
}

const upgrade = (operationId: string) => ({ type: "UPGRADE_ROOM", roomId, operationId }) as const;
const sell = (operationId: string) => ({ type: "SELL_ROOM", roomId, operationId }) as const;
const sum = (prices: readonly number[]) => prices.reduce((total, price) => total + price, 0);
const refund = (upgradePayments: number) => Math.floor((bathroomConstruction + upgradePayments) * roomResalePercent / 100);

function buyTo(state: GameState, target: RoomUpgradeLevel, rules = context) {
  for (let level = room(state).upgradeLevel + 1; level <= target; level++) {
    state = applied(state, upgrade(`fprices.upgrade.${level}`), rules);
  }
  return state;
}

function legacyBytes(level: RoomUpgradeLevel, includeTrainedEmployee = false) {
  let state = buildRoom();
  if (includeTrainedEmployee) {
    state = applied(state, { type: "HIRE_STAFF", staffRoleDefinitionId: "staff.receptionist", employeeId, operationId: "fprices.hire" });
    state.employees.find(employee => employee.id === employeeId)!.trainingLevel = 5;
  }
  // A retained release 66 save can have the owned tier and cash without
  // purchase receipts. Build its released room record and debit the old ladder.
  const saved = JSON.parse(serializeGameState(state)) as GameState;
  const { id, roomDefinitionId, x, y, orientation, doorSide, cleanliness, upkeepOutage, maintenance } = room(saved);
  saved.rooms = saved.rooms.map(entry => entry.id === id
    ? { id, roomDefinitionId, x, y, orientation, doorSide, cleanliness, upkeepOutage, maintenance, upgradeLevel: level } : entry);
  return JSON.stringify(fund(saved, saved.cashCents - sum(release66[bathroom].slice(0, level - 1)) * 100));
}

function expectSale(state: GameState, paidUpgrades: number, rules = context) {
  const sold = applied(state, sell("fprices.sell"), rules);
  const expected = refund(paidUpgrades);
  expect({
    quoted: getRoomResaleValue(state, roomId, rules),
    creditedCents: sold.cashCents - state.cashCents,
    roomRemoved: !sold.rooms.some(entry => entry.id === roomId),
  }).toEqual({ quoted: expected, creditedCents: expected * 100, roomRemoved: true });
}

it.each([
  { definition: "room.examination", tier: 2 },
  { definition: "room.examination", tier: 3 },
  { definition: "room.examination", tier: 4 },
  { definition: "room.examination", tier: 5 },
  { definition: "room.executive_office", tier: 4 },
  { definition: "room.executive_office", tier: 5 },
] as const)("$definition to $tier stars quotes and charges the approved price and refuses one cent short", ({ definition, tier }) => {
  const state = buyTo(buildRoom(definition), (tier - 1) as RoomUpgradeLevel);
  const cost = release66[definition][tier - 2]! * multipliers[tier - 2]!;
  const cents = cost * 100;
  const short = gameReducer(fund(state, cents - 1), upgrade("fprices.short"));
  const command = upgrade("fprices.exact");
  const bought = gameReducer(fund(state, cents), command);
  const retried = gameReducer(bought, command);
  expect({
    quote: getNextRoomUpgradeCost(state, roomId),
    short: [short.operationReceipts["fprices.short"]?.status, short.cashCents, room(short).upgradeLevel],
    bought: [bought.operationReceipts[command.operationId]?.status, bought.cashCents, room(bought).upgradeLevel],
    retry: [retried.cashCents, room(retried).upgradeLevel],
  }).toEqual({ quote: cost, short: ["rejected", cents - 1, tier - 1], bought: ["applied", 0, tier], retry: [0, tier] });
});

it("opens a release 66 owned room and trained employee without a debit, credit, downgrade or device save write", () => {
  const serializedState = legacyBytes(5, true);
  const old = JSON.parse(serializedState) as GameState;
  const stored = JSON.stringify({
    ...createFreshProfile(),
    activeCampaignId: old.campaignId,
    campaigns: [{ campaignId: old.campaignId, name: "Public Price Test Clinic", status: "resumable",
      createdAtRealMs: 0, updatedAtRealMs: 0, serializedState }],
  });
  const storage = {
    getItem: vi.fn((key: string) => key === PROTOTYPE_PROFILE_KEY ? stored : null),
    setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn(),
  };
  vi.stubGlobal("window", { localStorage: storage });
  try {
    const { profile } = loadPrototypeProfile();
    const loaded = profile.campaigns.find(campaign => campaign.campaignId === old.campaignId)!.state;
    expect(room(loaded).upgradeLevel).toBe(5);
    expect(loaded.employees.find(employee => employee.id === employeeId)?.trainingLevel).toBe(5);
    expect(loaded.cashCents).toBe(old.cashCents);
    expect(loaded.learningHistories).toEqual(old.learningHistories);
    expect(storage.getItem).toHaveBeenCalledWith(PROTOTYPE_PROFILE_KEY);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.clear).not.toHaveBeenCalled();
    expectSale(loaded, sum(release66[bathroom]));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("refunds a pre-change five-star room at the released investment after the catalog rises", () => {
  const opened = deserializeGameState(legacyBytes(5), repriced);
  expectSale(opened, sum(release66[bathroom]), repriced);
});

it("refunds a newly purchased five-star room on what was actually paid after save and reload", () => {
  const built = buildRoom();
  const bought = buyTo(built, 5);
  const paid = sum(bathroomPrices);
  expect.soft(built.cashCents - bought.cashCents).toBe(paid * 100);
  expectSale(deserializeGameState(serializeGameState(bought)), paid);
});

it.each([3, 4] as const)("preserves the mixed investment when a pre-change %s-star room buys its next tier", prior => {
  const opened = deserializeGameState(legacyBytes(prior), repriced);
  const upgraded = applied(opened, upgrade("fprices.mixed"), repriced);
  const newPrice = bathroomPrices[prior - 1]!;
  expect(opened.cashCents - upgraded.cashCents).toBe(newPrice * 100);
  expectSale(deserializeGameState(serializeGameState(upgraded), repriced),
    sum(release66[bathroom].slice(0, prior - 1)) + newPrice, repriced);
});

function exactUndo(before: GameState, after: ReturnType<typeof applyGameEvidenceCommand>, operationId: string) {
  const undo = applyGameEvidenceBuildUndo(after.checkpoint, before, operationId);
  const decoded = importGameEvidence(undo.checkpoint.snapshot, undo.checkpoint.evidence);
  const expected = serializeGameState(before);
  expect(serializeGameState(undo.state)).toBe(expected);
  expect(serializeGameState(decoded)).toBe(expected);
  return decoded;
}

it("undoes a higher-priced upgrade byte-exactly and sells on the restored pre-change investment", () => {
  const before = deserializeGameState(legacyBytes(4), repriced);
  const upgraded = applyGameEvidenceCommand(createGameEvidenceCheckpoint(before), upgrade("fprices.journal.upgrade"), repriced);
  expect(upgraded.state.operationReceipts["fprices.journal.upgrade"]?.status).toBe("applied");
  expect(before.cashCents - upgraded.state.cashCents).toBe(bathroomPrices[3]! * 100);
  expectSale(exactUndo(before, upgraded, "fprices.undo.upgrade"), sum(release66[bathroom].slice(0, 3)), repriced);
});

it("undoes a mixed-investment sale byte-exactly and preserves the refund on resale", () => {
  const old = deserializeGameState(legacyBytes(4), repriced);
  const before = applied(old, upgrade("fprices.mixed.before-sale"), repriced);
  const sold = applyGameEvidenceCommand(createGameEvidenceCheckpoint(before), sell("fprices.journal.sale"), repriced);
  expect(sold.state.operationReceipts["fprices.journal.sale"]?.status).toBe("applied");
  const paid = sum(release66[bathroom].slice(0, 3)) + bathroomPrices[3]!;
  expect.soft(sold.state.cashCents - before.cashCents).toBe(refund(paid) * 100);
  expectSale(exactUndo(before, sold, "fprices.undo.sale"), paid, repriced);
});
