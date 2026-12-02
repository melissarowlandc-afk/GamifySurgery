import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { WorkerOptions } from "node:worker_threads";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  deserializeGameState, getStaffRoleDefinition, operatingDayMinutes, PROTOTYPE_DOMAIN_CONTEXT,
  type GameCommand, type GameState,
} from "@gamify-surgery/game-domain";
import { clinicAlertCommand } from "../clinicAlertActions";
import { buildEligibleDoorSlots, createBuildDoorSlotReader } from "../viewModels";
import { codecTestCampaign } from "./codecTestSupport";
import { OperationalEngineClient, type OperationalEnginePort } from "./operationalEngineClient";
import { nativeOperationalEngineTestPort } from "./operationalEngineNativeTestSupport";
import { OperationalSessionView } from "./operationalSessionView";
import { createOperationalPlayerView, type OperationalViewArguments } from "./operationalViewProjection";
import { encodeCloudSnapshot, loadCloudSnapshot } from "./snapshotCodec";

const workerProbe = vi.hoisted(() => ({
  next: undefined as { buffer: SharedArrayBuffer; roles: string[]; slots: typeof slots } | undefined,
}));

vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const preload = new URL("./playerViewTickWork.native.testSupport.mjs", import.meta.url);
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        const probe = workerProbe.next;
        super(filename, probe ? {
          ...options, execArgv: ["--import", preload.href], workerData: { playerViewTickProbe: probe },
        } : options);
      }
    },
  };
});

const slots = { projections: 0, needsYou: 1, feed: 2, staffOptions: 3, staffRoles: 4, retained: 5, firstRole: 6 };
const roleIds = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility.staffRoleDefinitions.map(role => role.id);
const warmupTicks = 12;
const observedTicks = 60;
const initialRealMs = 1_800_000_000_000;
const minuteMs = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.clock.realMillisecondsPerFacilityMinuteAt1x;
const dayMinutes = operatingDayMinutes(PROTOTYPE_DOMAIN_CONTEXT);
const lineage = { branchId: "player.view.work", sequence: 0, parents: [] };

// UTF-8 reply patch bytes from the 60 accepted commands on the unfixed base,
// in order. A per-reply bound catches increases that a median could hide.
const basePatchBytes = [
  19626, 23079, 25137, 26843, 20268, 21273, 29068, 18855, 26422, 18504,
  27581, 26915, 19319, 21821, 21616, 26896, 22604, 21472, 29827, 28888,
  20052, 24974, 21827, 18878, 19547, 20536, 30042, 31305, 27402, 20753,
  27089, 31642, 33877, 33858, 24308, 30606, 21448, 21603, 26657, 24895,
  21443, 21445, 27681, 21008, 34019, 21807, 26583, 29847, 25501, 22726,
  30711, 25199, 23207, 33950, 24726, 30240, 20726, 25743, 27274, 29982,
];

function closedArgs(state: GameState): OperationalViewArguments {
  return [state.openChartEncounterId, false, null, false, null, 0, undefined, [], false];
}

function atViewTime<T>(asOfRealMs: number, read: () => T): T {
  const realNow = Date.now;
  Date.now = () => asOfRealMs;
  try {
    return read();
  } finally {
    Date.now = realNow;
  }
}

function freshView(state: GameState, args: OperationalViewArguments, asOfRealMs: number) {
  // Use the full stateless projection with an independent state identity.
  return atViewTime(asOfRealMs, () => createOperationalPlayerView(structuredClone(state), args, asOfRealMs));
}

function observeNativePort(clock: () => number, onViewPatch: (bytes: number) => void): OperationalEnginePort {
  const native = nativeOperationalEngineTestPort();
  const port: OperationalEnginePort = {
    onmessage: null, onerror: null, onmessageerror: null, terminate: () => native.terminate(),
    postMessage(request) {
      if (request.kind === "command" && request.projection) {
        native.postMessage({ ...request, projection: { ...request.projection, asOfRealMs: clock() } });
      } else {
        native.postMessage(request);
      }
    },
  };
  native.onmessage = event => {
    const reply = event.data;
    if ("kind" in reply && reply.kind === "applied" && reply.projection) {
      const patch = reply.projection.patch;
      onViewPatch(patch === undefined ? 0 : Buffer.byteLength(JSON.stringify(patch), "utf8"));
    }
    port.onmessage?.(event);
  };
  native.onerror = event => port.onerror?.(event);
  native.onmessageerror = event => port.onmessageerror?.(event);
  return port;
}

function createProbe() {
  const counts = new Int32Array(new SharedArrayBuffer((slots.firstRole + roleIds.length) * Int32Array.BYTES_PER_ELEMENT));
  return {
    install() { workerProbe.next = { buffer: counts.buffer as SharedArrayBuffer, roles: roleIds, slots }; },
    reset() {
      for (let i = 0; i < counts.length; i++) Atomics.store(counts, i, i === slots.retained ? -1 : 0);
    },
    read() {
      const readSlot = (slot: number) => Atomics.load(counts, slot);
      return {
        projections: readSlot(slots.projections),
        needsYou: readSlot(slots.needsYou),
        feed: readSlot(slots.feed),
        staffOptions: readSlot(slots.staffOptions),
        staffRoles: readSlot(slots.staffRoles),
        retained: readSlot(slots.retained),
        capacityByRole: roleIds.map((_, i) => readSlot(slots.firstRole + i)),
      };
    },
  };
}

type Probe = ReturnType<typeof createProbe>;
type WorkSample = ReturnType<Probe["read"]>;
let opening: Awaited<ReturnType<typeof loadCloudSnapshot>>;
let openingSaveSizes: Awaited<ReturnType<typeof encodeCloudSnapshot>>["sizes"];

beforeAll(async () => {
  const path = new URL("../../../../../tests/fixtures/level-five-integration-checkpoints-20261012.json", import.meta.url);
  const source = JSON.stringify(JSON.parse(readFileSync(path, "utf8"))["integration-running"]);
  const campaign = codecTestCampaign(source);
  const encoded = await encodeCloudSnapshot({ state: deserializeGameState(source), campaign, lineage });
  openingSaveSizes = encoded.sizes;
  opening = await loadCloudSnapshot({ snapshot: encoded.snapshot, revision: "1", expectedRevision: "1",
    expectedCampaignId: campaign.campaignId, lineage });
  expect(opening.state.facilityLevel).toBe(5);
});

async function openClinic(probe: Probe = createProbe()) {
  let now = initialRealMs;
  let latestPatchBytes = -1;
  const args = closedArgs(opening.state);
  probe.reset();
  const client = await OperationalEngineClient.create({
    checkpoint: opening.checkpoint, visibleState: opening.state, atRealMs: now, snapshotOnly: true,
    projection: { revision: 0, args, asOfRealMs: now, followOpenChart: true },
  }, () => {
    probe.install();
    try {
      return observeNativePort(() => now, bytes => { latestPatchBytes = bytes; });
    } finally {
      workerProbe.next = undefined;
    }
  });
  client.setProjection(args, true);
  const panel = new OperationalSessionView(panelArgs => client.setProjection(panelArgs, true), () => {
    throw new Error("First panel read fell back to a full client projection");
  });
  panel.publish(client.state, args, client.view ?? undefined);
  const readDoorSlots = createBuildDoorSlotReader();

  async function send(command: GameCommand) {
    probe.reset();
    latestPatchBytes = -1;
    const result = await client.execute(command);
    const receipt = result.state.operationReceipts[command.operationId];
    expect(result.replayed, command.operationId).toBe(false);
    expect(result.delta, command.operationId).not.toBeNull();
    expect(receipt?.status, receipt?.message ?? command.operationId).toBe("applied");
    expect(result.projection?.asOfRealMs).toBe(now);
    expect(result.viewArguments).toStrictEqual(closedArgs(result.state));
    expect(latestPatchBytes).toBeGreaterThanOrEqual(0);
    if (!result.view || result.view !== client.view) throw new Error("Worker did not publish a view for the accepted command");
    panel.publish(result.state, result.viewArguments, result.view);
    return { view: result.view, patchBytes: latestPatchBytes };
  }

  async function tick() {
    const before = client.state.facilityTick;
    now += minuteMs;
    const result = await send({ type: "ADVANCE_TICK", operationId: `view.tick.${before - opening.state.facilityTick}`, advancedAtRealMs: now });
    expect(client.state.facilityTick).toBe(before + 1);
    return result;
  }

  return { client, panel, readDoorSlots, send, tick, clock: () => now };
}

type Clinic = Awaited<ReturnType<typeof openClinic>>;

async function warmClinic(clinic: Clinic) {
  await clinic.send({ type: "SET_PAUSED", paused: false, operationId: "view.open" });
  for (let i = 0; i < warmupTicks; i++) await clinic.tick();
}

const capacityInputs = (state: GameState) => state.rooms.map(room => [room.id, room.roomDefinitionId]);
const feedEpoch = (state: GameState) => [
  Math.floor(state.facilityTick / dayMinutes), state.events, state.environment.facilityConditionOccurrences,
  state.alertHumor.guidanceTips,
];
const fsrsCards = (state: GameState) => JSON.stringify(
  Object.entries(state.learningHistories).map(([id, history]) => [id, history.card]),
);

async function measureSteadyTicks() {
  const probe = createProbe();
  const clinic = await openClinic(probe);
  try {
    const cold = probe.read();
    const { state: initialState, view: initialView } = clinic.client;
    const coldParity = isDeepStrictEqual(initialView, freshView(initialState, closedArgs(initialState), clinic.clock()));
    const initialCards = fsrsCards(initialState);
    await warmClinic(clinic);
    let priorState = clinic.client.state;
    let priorFull = freshView(priorState, closedArgs(priorState), clinic.clock());
    const samples = [];
    for (let i = 0; i < observedTicks; i++) {
      const { view, patchBytes } = await clinic.tick();
      const state = clinic.client.state;
      const full = freshView(state, closedArgs(state), clinic.clock());
      // Ignore lifecycle epochs in which events, guidance, or the operating
      // day changed. Fresh, ordered section values imply semantic stability
      // even as the reducer replaces arrays and moves employees.
      const sameFeedEpoch = isDeepStrictEqual(feedEpoch(priorState), feedEpoch(state));
      samples.push({
        patchBytes, work: probe.read(), parity: isDeepStrictEqual(view, full),
        steady: {
          capacity: isDeepStrictEqual(capacityInputs(priorState), capacityInputs(state)),
          staffOptions: isDeepStrictEqual(priorFull.staffOptions, full.staffOptions),
          staffRoles: isDeepStrictEqual(priorFull.staffRoles, full.staffRoles),
          feed: sameFeedEpoch && isDeepStrictEqual(priorFull.messages, full.messages),
          needsYou: sameFeedEpoch && isDeepStrictEqual(priorFull.needsYou, full.needsYou),
        },
      });
      priorState = state;
      priorFull = full;
    }
    const finalSave = await encodeCloudSnapshot({ state: clinic.client.state, campaign: opening.campaign, lineage });
    return { cold, coldParity, samples, finalSaveSizes: finalSave.sizes, cardsUnchanged: fsrsCards(clinic.client.state) === initialCards };
  } finally {
    clinic.client.dispose();
  }
}

const totalCapacity = (work: WorkSample) => work.capacityByRole.reduce((sum, calls) => sum + calls, 0);

describe("Level 5 native steady-tick player view", () => {
  let run: Awaited<ReturnType<typeof measureSteadyTicks>>;
  beforeAll(async () => { run = await measureSteadyTicks(); });

  it("publishes 60 accepted views equal to independent full projections", () => {
    expect(run.cold.projections).toBe(1);
    expect(run.coldParity, "Initial published view equals a fresh full projection").toBe(true);
    expect(run.samples.map(sample => sample.work.projections)).toEqual(Array(observedTicks).fill(1));
    expect(run.samples.flatMap((sample, index) => sample.parity ? [] : [index + 1]),
      "Ticks with a difference from the fresh full view").toEqual([]);
  });

  it("derives capacity at most once per role and Needs You at most once per projection", () => {
    const allWork = [run.cold, ...run.samples.map(sample => sample.work)];
    const maxCapacityPerRole = Math.max(...allWork.flatMap(work => work.capacityByRole));
    const maxNeedsYou = Math.max(...allWork.map(work => work.needsYou));
    console.info("Player-view cold and steady work", JSON.stringify({
      cold: { capacity: totalCapacity(run.cold), needsYou: run.cold.needsYou, feed: run.cold.feed },
      steady: {
        capacity: run.samples.reduce((sum, sample) => sum + totalCapacity(sample.work), 0),
        needsYou: run.samples.reduce((sum, sample) => sum + sample.work.needsYou, 0),
        feed: run.samples.reduce((sum, sample) => sum + sample.work.feed, 0),
      },
      maxCapacityPerRole, maxNeedsYou,
    }));
    expect.soft(maxCapacityPerRole, "Most capacity calls for one role in one view").toBeLessThanOrEqual(1);
    expect.soft(maxNeedsYou, "Most Needs You calls in one view").toBeLessThanOrEqual(1);
  });

  it("stops rebuilding hiring, staff roles, Feed and Needs You on unchanged inputs", () => {
    const metrics = (["capacity", "staffOptions", "staffRoles", "feed", "needsYou"] as const).map(section => {
      const unchanged = run.samples.filter(sample => sample.steady[section]);
      const work = unchanged.reduce((count, sample) =>
        count + (section === "capacity" ? totalCapacity(sample.work) : sample.work[section]), 0);
      return { section, stableTicks: unchanged.length, work };
    });
    console.info("Player-view work with unchanged inputs", JSON.stringify(metrics));
    for (const { section, stableTicks, work } of metrics) {
      expect(stableTicks, `${section} must have steady inputs in the public run`).toBeGreaterThan(0);
      expect.soft(work, `${section} work on ${stableTicks} unchanged ticks`).toBe(0);
    }
  });

  it("does not increase UTF-8 view-patch bytes on any of the 60 replies", () => {
    const bytes = run.samples.map(sample => sample.patchBytes);
    console.info("Player-view transport and format-3 sizes", JSON.stringify({
      patchBytes: { min: Math.min(...bytes), max: Math.max(...bytes), total: bytes.reduce((a, b) => a + b, 0) },
      openingSave: openingSaveSizes, finalSave: run.finalSaveSizes,
    }));
    expect(bytes).toHaveLength(basePatchBytes.length);
    expect(bytes.flatMap((actual, i) => actual <= basePatchBytes[i]! ? [] : [{ tick: i + 1, actual, base: basePatchBytes[i] }])).toEqual([]);
  });

  it("keeps the serialized FSRS cards and due dates byte-identical", () => {
    expect(run.cardsUnchanged).toBe(true);
  });

  it("keeps at most one retained worker entry per view section (requires OperationalViewReuse.retainedViewSectionEntriesForTest)", () => {
    const retained = run.samples.map(sample => sample.work.retained);
    expect(Math.min(...retained), "The worker census must be available on every tick").toBeGreaterThanOrEqual(0);
    expect(Math.max(...retained), "The largest retained section on any tick").toBeLessThanOrEqual(1);
  });
});

const existingReadingRoom = "room.m9.reading";
const radiologist = "staff.radiologist";

function expectFreshFirstOpen(clinic: Clinic, roomId = existingReadingRoom) {
  const { state, view } = clinic.client;
  const args = closedArgs(state);
  const now = clinic.clock();
  atViewTime(now, () => {
    const fresh = freshView(state, args, now);
    expect(isDeepStrictEqual(view, fresh), "Published worker view after the change").toBe(true);
    expect(isDeepStrictEqual(clinic.panel.read(state, args), fresh), "First Staff and Alerts panel values").toBe(true);

    // Build is decorated on the client. Doors Place slots are read lazily by
    // AppShell when that tool first opens, outside the worker view patch.
    const buildArgs: OperationalViewArguments = [args[0], false, null, true, roomId, 0, undefined, [], false];
    const build = clinic.panel.read(state, buildArgs);
    expect(isDeepStrictEqual(build, freshView(state, buildArgs, now)), "First Build panel values").toBe(true);
    expect(build.facility.selectedRoomInstanceId).toBe(roomId);
    const firstDoors = clinic.readDoorSlots(state, build.facility.selectedRoomInstanceId ?? null);
    expect(firstDoors.length, "Door slots must be exercised").toBeGreaterThan(0);
    expect(firstDoors.some(slot => slot.roomInstanceId === roomId), "Doors Place offers the selected room").toBe(true);
    expect(isDeepStrictEqual(firstDoors, buildEligibleDoorSlots(structuredClone(state), roomId)),
      "First Doors Place slots in order").toBe(true);
  });
}

async function withWarmedClinic(run: (clinic: Clinic) => Promise<void>) {
  const clinic = await openClinic();
  try {
    await warmClinic(clinic);
    await run(clinic);
  } finally {
    clinic.client.dispose();
  }
}

describe("Level 5 native player-view invalidation", () => {
  it("publishes increased hiring capacity when a compatible room is built", () => withWarmedClinic(async clinic => {
    const oldRole = clinic.client.view!.staffRoles.find(role => role.id === radiologist)!;
    const roster = clinic.client.state.employees.map(employee => employee.id);
    const roomId = "view.new-reading";
    const { view } = await clinic.send({ type: "PLACE_ROOM", operationId: "view.build-reading",
      roomId, roomDefinitionId: "room.reading", x: 36, y: 13 });
    expect(clinic.client.state.employees.map(employee => employee.id)).toEqual(roster);
    expect(view.staffRoles.find(role => role.id === radiologist)?.maximumCount).toBeGreaterThan(oldRole.maximumCount);
    expectFreshFirstOpen(clinic, roomId);
  }));

  it("publishes a hire and the new roster without changing room capacity", () => withWarmedClinic(async clinic => {
    const oldRole = clinic.client.view!.staffRoles.find(role => role.id === radiologist)!;
    const rooms = capacityInputs(clinic.client.state);
    const employeeId = "view.new-radiologist";
    const { view } = await clinic.send({ type: "HIRE_STAFF", operationId: "view.hire", staffRoleDefinitionId: radiologist, employeeId });
    const role = view.staffRoles.find(row => row.id === radiologist)!;
    expect(capacityInputs(clinic.client.state)).toEqual(rooms);
    expect(role.maximumCount).toBe(oldRole.maximumCount);
    expect(role.currentCount).toBe(oldRole.currentCount + 1);
    expect(role.employees.some(employee => employee.id === employeeId)).toBe(true);
    expectFreshFirstOpen(clinic);
  }));

  it("updates Needs You and hiring when only cash crosses funding thresholds", () => withWarmedClinic(async clinic => {
    // Spend the public checkpoint's cash with real builds. The last change
    // under test is cash-only, on the newly settled layout and same roster.
    const purchases = [
      ["laboratory", [[0, 0]]], ["reading", [[3, 0], [7, 0], [11, 0]]], ["ct", [[15, 0], [19, 0]]],
      ["endoscopy", [[23, 0], [27, 0], [31, 0], [35, 0], [39, 0], [43, 0]]], ["wound_ostomy", [[47, 0]]],
      ["glp1_telehealth_suite", [[50, 0], [53, 0], [56, 0], [59, 0], [62, 0]]], ["pharmacy", [[65, 0], [68, 0]]],
      ["gift_shop", [[50, 2]]], ["indoor_garden", [[53, 2], [57, 2], [61, 2]]], ["ultrasound", [[0, 3], [23, 3]]],
      ["periop_recovery", [[26, 3], [65, 3], [3, 4], [9, 4]]], ["ambulatory_or", [[32, 3], [36, 3], [40, 3], [44, 3]]],
      ["staff_break", [[15, 4], [19, 4]]], ["minor_procedure", [[48, 5], [0, 6], [23, 6]]],
      ["pediatric_waiting", [[51, 6]]], ["pediatric_examination", [[55, 6]]],
      ["hallway", [[71, 0], [71, 1], [71, 2], [71, 3]]],
    ] as const;
    for (const [definition, points] of purchases) {
      for (const [x, y] of points) {
        const roomId = `view.budget.${x}.${y}`;
        await clinic.send({ type: "PLACE_ROOM", operationId: roomId, roomId, roomDefinitionId: `room.${definition}`, x, y });
      }
    }
    const payroll = clinic.client.view!.needsYou.find(row => row.kind === "payroll");
    expect(payroll?.action, "Unfunded payroll has an available Needs You action").toBeDefined();
    const funded = await clinic.send({ type: "DEV_ADD_MONEY", operationId: "view.cross-payroll-threshold" });
    expect(funded.view.needsYou.some(row => row.kind === "payroll")).toBe(false);
    expectFreshFirstOpen(clinic);

    await clinic.send({ type: "DEV_ADD_MONEY", operationId: "view.stage-hiring-threshold" });
    const before = clinic.client.state;
    const hiringCost = getStaffRoleDefinition(radiologist)!.hiringCost;
    expect(before.cash).toBeLessThan(hiringCost);
    expect(clinic.client.view!.staffOptions.find(option => option.id === radiologist)?.enabled).toBe(false);
    expect(clinic.client.view!.staffRoles.find(role => role.id === radiologist)?.canHire).toBe(false);

    const { view } = await clinic.send({ type: "DEV_ADD_MONEY", operationId: "view.cross-hiring-threshold" });
    expect(clinic.client.state.cash).toBeGreaterThanOrEqual(hiringCost);
    expect(clinic.client.state.rooms).toStrictEqual(before.rooms);
    expect(clinic.client.state.employees).toStrictEqual(before.employees);
    expect(view.staffOptions.find(option => option.id === radiologist)?.enabled).toBe(true);
    expect(view.staffRoles.find(role => role.id === radiologist)?.canHire).toBe(true);
    expectFreshFirstOpen(clinic);
  }));

  it("updates Feed actions after carrying out an actionable guidance tip", () => withWarmedClinic(async clinic => {
    const tip = clinic.client.view!.messages.find(row => row.rowKind === "tip" && row.action?.kind === "upgrade_room");
    expect(tip?.action, "This public checkpoint has an actionable upgrade tip").toBeDefined();
    const command = clinicAlertCommand(tip!.action!, "view.guidance");
    expect(command?.type).toBe("UPGRADE_ROOM");
    if (command?.type !== "UPGRADE_ROOM") throw new Error("Expected an upgrade command from the tip");
    const oldLevel = clinic.client.state.rooms.find(room => room.id === command.roomId)?.upgradeLevel;
    const { view } = await clinic.send({ ...command, operationId: "view.apply-guidance-tip" });
    expect(clinic.client.state.rooms.find(room => room.id === command.roomId)?.upgradeLevel).toBe(oldLevel! + 1);
    expect(view.messages.find(row => row.id === tip!.id)?.action).not.toStrictEqual(tip!.action);
    expectFreshFirstOpen(clinic);
  }));

  it("publishes the day-summary row on the first tick at operating-day rollover", () => withWarmedClinic(async clinic => {
    const boundary = (Math.floor(clinic.client.state.facilityTick / dayMinutes) + 1) * dayMinutes;
    while (clinic.client.state.facilityTick < boundary - 1) await clinic.tick();
    const previousRows = clinic.client.view!.messages;
    const { view } = await clinic.tick();
    const event = clinic.client.state.events.find(row => row.type === "day_rollover" && row.facilityTick === boundary);
    expect(event).toBeDefined();
    expect(previousRows.some(row => row.id === event!.id)).toBe(false);
    expect(view.messages.find(row => row.id === event!.id)?.rowKind).toBe("day_summary");
    expectFreshFirstOpen(clinic);
  }));
});
