import { createHash } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint, gameEvidenceDelta, gameReducer,
  getEmployeeEffectiveMorale, getFacilityProgressionStatus, getRoomDefinition, getRoomSalePreview, getRotatedFootprint, getStaffRoleDefinition,
  importGameEvidence, restoreGameEvidenceJournal,
} from "../src";
// Use the same source path for the reducer and its ESM imports even when the
// player config preserves workspace symlinks.
import * as guidance from "../src/guidance-tips";
import * as training from "../src/employee-training";
import * as navigation from "../src/care-room-access";
import * as capacity from "../src/room-capacity";
import * as queries from "../src/settledStateQueries";
import { upcomingOperatingPostingIsUnderfunded } from "../src/departure-risk-alerts";
import { createClinicFeedView } from "../../../apps/player/src/session/alertsEventsViewModel";
import { serializeSnapshotState } from "../../../apps/player/src/session/cloud/snapshotNumberRecovery";
import { journalRowText, LocalJournalDrain, MemoryJournalStorage } from "../../../apps/player/src/session/localJournal";
import { campaignId, doorId, employeeId, guidanceClinic, lastMinute, openingTick, postingMinute, roomId, warmTicks }
  from "./guidance-signature-work.fixture";

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const hash = value => sha256(JSON.stringify(value));
const fsrsBytes = state => JSON.stringify([state.learningHistories, state.reviewIntents]);
const writerGeneration = `${campaignId}.writer`;
const campaign = { campaignId, name: "Public guidance work clinic", status: "resumable", createdAtRealMs: 0, updatedAtRealMs: 0,
  tutorial: { guidance: null, introDismissed: true, dailyRoutinePause: null, dailyRoutineTipAcknowledgments: [] } };
const rowFields = { campaign, writerGeneration, usageQuestions: [] };

// Opening SHA selects the stock timeline. Each pin covers ordered, labeled
// fingerprints of the uncompressed bytes after every admitted operation.
const sharedPins = {
  guidance: "2b856170509f2edfcdb48164a6f0db4a7ade300f492fa8f4a6dda7292185f622",
  fsrs: "232ed3959624789664eb36f39f8c4b0fa08a5034c06e5ec059a8bd660df70001",
  ids: "8ccf4ed72573e1774893a207be3f3c3d69ae525588bfc0de6a35fa185c1c054e",
};
const pinsByOpening = {
  // Plain release 61, f789c43a.
  "568fd4233b66bd0ab202b412544758b107367dcdf0c26fd97734da636d6f3900": {
    ...sharedPins,
    state: "c2f61930839341f735189020a6d424dbb2a8ca41256e06ce665e67aea8b2986b",
    records: "0abc398cf11a9efde5538509ab1bd04d982d166e3766fbf1140da58a5b22c49e",
    patches: "f4a67569545fd3698f9936c0d2bd08f915fabcf3080f3c2211a497f192b552f9",
    sealed: "64a7928fe0d2844c3c0c35db70f6fdf4c3e94fe2639a149d6471071d663152a2",
  },
  // Release 67 with accepted morale/pay.
  "dfdec55ce18b5e25275f46b459a5e97a24abf0b63fb083f0c645f6ad84a554e6": {
    ...sharedPins,
    guidance: "048ceda21bbd540ef2e3d631362232bcb20cd440acdcb17194a539308a46d713",
    ids: "51836728ee6972437002af6f309c87425c63a0dbfdc9ebd2811b4b56b4ba5d08",
    state: "7ad772e72f5e76a808d05afeac5e9265678c151e3c0ff8868b7dd1b496155cfb",
    records: "5a5a8c78050d4904148aa135930c383e11595afe5bd3d33bb18ea89a8895e9d1",
    patches: "77c40d829a36e2908aff777ff61712d7b8757d86e8c409e0519092618787da0e",
    sealed: "8ac7c915bbf068f46ccc0bbd11322d132231621782f497e97a80bb2e8364eb18",
  },
};

const inputs = ["rooms", "doors", "employees", "assignments"];

function watchRead(object, key, onRead) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  let value = descriptor.value;
  Object.defineProperty(object, key, { configurable: descriptor.configurable, enumerable: descriptor.enumerable,
    get() { onRead(); return value; }, set(next) { value = next; } });
  return () => Object.defineProperty(object, key, { ...descriptor, value });
}

function watchSignatureSourceReads(state, record) {
  const restore = [];
  for (const employee of state.employees) restore.push(watchRead(employee, "homeRoomInstanceId", () => record("assignments")));
  for (const key of ["rooms", "doors", "employees"]) {
    const collection = state[key];
    for (let index = 0; index < collection.length; index++) restore.push(watchRead(collection, index, () => record(key)));
  }
  return () => restore.reverse().forEach(reset => reset());
}

function observeGuidance() {
  let measuring = false, inGuidance;
  let trainingQuoteDepth = 0;
  const ticks = [];
  const advance = guidance.advanceGuidanceTips;
  const projection = queries.withSettledStateQueries;
  const findPath = navigation.findCareAwareFacilityPath;
  const getTrainingQuote = training.getEmployeeTrainingQuote;
  const spies = [
    vi.spyOn(guidance, "advanceGuidanceTips").mockImplementation((state, context, asOf) => {
      if (!measuring) return advance(state, context, asOf);
      const sizes = { rooms: state.rooms.length, doors: state.doors.length, employees: state.employees.length, assignments: state.employees.length };
      const reads = { rooms: 0, doors: 0, employees: 0, assignments: 0 };
      const projectedReads = { ...reads };
      const { environment, patientSatisfaction } = context.balanceRelease;
      const canPraise = guidance.guidanceFounderIsFree(state) && state.employees.some(employee =>
        !employee.training && !employee.facilityTask && getEmployeeEffectiveMorale(state, employee) < patientSatisfaction.happyStaffMoraleThreshold &&
        (employee.lastPraisedAtFacilityTick === null || state.facilityTick - employee.lastPraisedAtFacilityTick >= environment.praiseCooldownMinutes));
      const tick = { sizes, reads, projectedReads, routes: 0, excludedTrainingRoutes: 0, canPraise };
      inGuidance = tick;
      // Count inspected elements through the real reducer phase. Keep the
      // arrays' identity and exclude the separate read-only candidate queries.
      const unwatch = watchSignatureSourceReads(state, key => { reads[key]++; });
      try { return advance(state, context, asOf); }
      finally {
        unwatch();
        inGuidance = undefined;
        for (const key of inputs) reads[key] -= projectedReads[key];
        const roots = Object.values(state.alertHumor.guidanceTips.observations);
        tick.roots = roots.length;
        tick.changedRoots = roots.filter(root => root.changedAtTick === state.facilityTick).length;
        ticks.push(tick);
      }
    }),
    vi.spyOn(queries, "withSettledStateQueries").mockImplementation((state, read) => {
      if (!inGuidance) return projection(state, read);
      const { reads, projectedReads } = inGuidance;
      const before = { ...reads };
      const excluded = { ...projectedReads };
      const result = projection(state, read);
      if (Array.isArray(result) && result.every(candidate => candidate?.rootKey && candidate.id?.startsWith("tip."))) {
        for (const key of inputs) projectedReads[key] = excluded[key] + reads[key] - before[key];
      }
      return result;
    }),
    vi.spyOn(training, "getEmployeeTrainingQuote").mockImplementation((...args) => {
      trainingQuoteDepth++;
      try { return getTrainingQuote(...args); }
      finally { trainingQuoteDepth--; }
    }),
    vi.spyOn(navigation, "findCareAwareFacilityPath").mockImplementation((...args) => {
      if (inGuidance) {
        if (trainingQuoteDepth > 0) inGuidance.excludedTrainingRoutes++;
        else inGuidance.routes++;
      }
      return findPath(...args);
    }),
  ];
  return {
    ticks,
    tick(run) {
      measuring = true;
      try { return run(); } finally { measuring = false; }
    },
    stop() { spies.forEach(spy => spy.mockRestore()); },
  };
}

function tickCommand(minute) {
  return { type: "ADVANCE_TICK", operationId: `${campaignId}.tick.${minute}`, advancedAtRealMs: openingTick * 60_000 + minute * 250 };
}

function runSmallClinic() {
  let { state, context } = guidanceClinic(1);
  const probe = observeGuidance();
  try {
    for (let minute = 1; minute <= warmTicks; minute++) {
      const command = tickCommand(minute);
      state = probe.tick(() => gameReducer(state, command, context));
      expect(state.operationReceipts[command.operationId]?.status).toBe("applied");
      expect([state.facilityTick, state.simulationSpeed]).toEqual([openingTick + minute, 4]);
    }
    return probe.ticks;
  } finally { probe.stop(); }
}

function guidanceFrame(state, context) {
  const tips = state.alertHumor.guidanceTips;
  // The feed accepts preprojected quotes. Evaluate them with the same compact
  // room footprints as the reducer so the feed can display a live remedy.
  const candidates = guidance.evaluateGuidanceTipCandidates(state, context);
  const tipKey = ({ tipId, targetKey }) => `${tipId}|${targetKey}`;
  const latest = new Map(tips.history.map(tip => [tipKey(tip), tip.id]));
  const tipQuotes = candidates.flatMap(({ id, targetKey, action, actionLabel }) => {
    const receiptId = latest.get(tipKey({ tipId: id, targetKey }));
    return receiptId && action ? [{ receiptId, action, actionLabel }] : [];
  });
  const visible = createClinicFeedView(state, [], { tipQuotes, checks: [], usesWallClock: false }).filter(row => row.rowKind === "tip");
  return {
    tick: state.facilityTick, eligibility: tips.eligibleSince, observations: tips.observations, locks: tips.rootLocks,
    timing: [tips.lastEmittedAtTick, tips.lastDireAtTick, tips.lastEmittedById, tips.lastEmittedByFamily, tips.rollingEmissionTicks],
    candidates: candidates.map(({ id, targetKey, rootKey, lastFixTick, action }) => [id, targetKey, rootKey, lastFixTick, action]),
    receipts: tips.history.map(({ id, tipId, targetKey, rootKey, emittedAtTick }) => [id, tipId, targetKey, rootKey, emittedAtTick]),
    visible: visible.map(row => [row.id, row.sortKey, row.action ?? null]),
  };
}

function occupiedRoom(state, context, { x, y }) {
  return state.rooms.find(room => {
    if (room.roomDefinitionId === "room.hallway") return false;
    const { width, height } = getRotatedFootprint(getRoomDefinition(room.roomDefinitionId, context), room.orientation);
    return x >= room.x && x < room.x + width && y >= room.y && y < room.y + height;
  })?.id;
}

async function runLargeClinic(opening, context, bayY) {
  const store = new MemoryJournalStorage();
  const initial = createGameEvidenceCheckpoint(opening);
  const seed = { ...rowFields, checkpoint: initial, source: null, confirmed: null,
    snapshotPolicy: { lineage: { branchId: campaignId, sequence: 0, parents: [] } } };
  const head = await store.bind(campaignId, writerGeneration, null, seed, hash(seed));
  const errors = [];
  const drain = new LocalJournalDrain(store, campaignId, writerGeneration, head.highWater, error => errors.push(error));
  const probe = observeGuidance();
  const frames = [];
  const outcomes = [];
  let checkpoint = initial, state = opening, cold, frame;
  const staff = name => state.employees.find(employee => employee.id === employeeId(name));
  const room = name => state.rooms.find(entry => entry.id === roomId(name));

  async function admit(label, result, tick = false) {
    expect(result.replayed, label).toBe(false);
    const delta = gameEvidenceDelta(checkpoint, result.checkpoint);
    drain.acceptAdmitted({ ...rowFields, delta }, tick, tick);
    expect(await drain.drain(), label).toBe(true);
    checkpoint = result.checkpoint;
    state = result.state;
    frame = guidanceFrame(state, context);
    frames.push({ label, guidance: hash(frame), state: sha256(serializeSnapshotState(state)),
      fsrs: sha256(fsrsBytes(state)), records: hash(delta.records), ids: hash(delta.records.map(record => record.id)), patches: hash(delta.patches) });
  }

  async function command(label, fields) {
    const command = { ...fields, operationId: `${campaignId}.${label}` };
    const tick = fields.type === "ADVANCE_TICK";
    const execute = () => applyGameEvidenceCommand(checkpoint, command, context);
    const result = tick ? probe.tick(execute) : execute();
    const receipt = result.state.operationReceipts[command.operationId];
    expect(receipt?.status, `${label}: ${receipt?.message}`).toBe("applied");
    await admit(label, result, tick);
  }

  try {
    const progression = getFacilityProgressionStatus(opening, context);
    expect(progression.requirements.filter(goal => !goal.met)).toEqual([]);
    expect(progression).toMatchObject({ eligible: true, nextFacilityLevel: 4 });
    expect(Object.keys(opening.learningHistories).length).toBeGreaterThan(0);
    for (let minute = 1; minute <= lastMinute; minute++) {
      switch (minute) {
        case 34:
          await command("advance-level", { type: "LEVEL_UP" });
          expect(state.facilityLevel).toBe(4);
          break;
        case 35:
          await command("build-wound-room", { type: "PLACE_ROOM", roomDefinitionId: "room.wound_ostomy", roomId: roomId("00-wound"), x: 8, y: bayY, orientation: 0 });
          await command("wound-door", { type: "PLACE_DOOR", doorId: doorId("wound"), roomId: roomId("00-wound"), side: "west", offset: 1 });
          await command("praise-reception", { type: "PRAISE_EMPLOYEE", employeeId: employeeId("reception") });
          break;
        case 36:
          await command("exam-door-remove", { type: "REMOVE_DOOR", doorId: doorId("exam.0") });
          expect(room("exam.0").upkeepOutage?.sinceFacilityTick).toBe(openingTick + minute - 1);
          break;
        case 37:
          await command("exam-door-replace", { type: "PLACE_DOOR", doorId: doorId("exam.new"), roomId: roomId("exam.0"), side: "east", offset: 2 });
          expect(room("exam.0").upkeepOutage).toBeUndefined();
          break;
        case 38:
          await command("move-xray", { type: "MOVE_ROOM", roomId: roomId("xray.0"), x: 8, y: bayY + 4 });
          break;
        case 39:
          await command("pause-build", { type: "SET_PAUSED", paused: true });
          {
            const target = state;
            await command("undo-build-room", { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: roomId("undo"), x: 7, y: bayY + 6 });
            expect(room("undo")).toBeDefined();
            const undone = applyGameEvidenceBuildUndo(checkpoint, target, `${campaignId}.undo`);
            expect(serializeSnapshotState(undone.state)).toBe(serializeSnapshotState(target));
            expect(undone.appendedEvidence.some(record => record.kind === "build-reversion" &&
              record.value.revertedOperationId === `${campaignId}.undo-build-room`)).toBe(true);
            await admit("undo", undone);
          }
          await command("resume-build", { type: "SET_PAUSED", paused: false });
          break;
        case 40:
          expect(staff("ultrasound.0.0").homeRoomInstanceId).toBe(roomId("ultrasound.0"));
          {
            const sale = getRoomSalePreview(state, roomId("ultrasound.0"), context);
            await command("sell-ultrasound", { type: "SELL_ROOM", roomId: roomId("ultrasound.0"), saleConfirmationToken: sale.confirmationToken });
          }
          expect(room("ultrasound.0")).toBeUndefined();
          expect(staff("ultrasound.0.0").homeRoomInstanceId).toBe(roomId("xray.0"));
          break;
        case 41:
          await command("fire-lab", { type: "FIRE_EMPLOYEE", employeeId: employeeId("lab.0.0") });
          expect(staff("lab.0.0")).toBeUndefined();
          break;
        case 42:
          await command("hire-lab", { type: "HIRE_STAFF", staffRoleDefinitionId: "staff.laboratory_technician", employeeId: employeeId("replacement"), displayName: "Test Lab Worker" });
          expect(staff("replacement")?.homeRoomInstanceId).toBe(roomId("lab.0"));
          break;
        case 43:
          await command("start-collection", { type: "START_SERVICE_OPERATION", incomeLineId: "income.collection", actorKind: "visitor" });
          break;
        case 44: {
          const role = getStaffRoleDefinition("staff.receptionist", context);
          await command("raise-salary", { type: "SET_EMPLOYEE_SALARY", employeeId: employeeId("reception"),
            salaryPerExpenseInterval: staff("reception").salaryPerExpenseInterval + role.salaryAdjustmentStep });
          break;
        }
        case 45:
          await command("hire-app", { type: "HIRE_STAFF", staffRoleDefinitionId: "staff.app", employeeId: employeeId("app"), displayName: "Test APP" });
          break;
        case 47:
          await command("appointments-on", { type: "SET_SERVICE_APPOINTMENTS_ENABLED", enabled: true });
          break;
        case 48:
          await command("appointments-off", { type: "SET_SERVICE_APPOINTMENTS_ENABLED", enabled: false });
          await command("raise-advertising", { type: "SET_ADVERTISING_LEVEL", level: 1 });
          break;
        case 49:
          await command("upgrade-exam", { type: "UPGRADE_ROOM", roomId: roomId("exam.0") });
          expect(room("exam.0").upgradeLevel).toBe(2);
          break;
        case 50:
          await command("rotate-exam", { type: "ROTATE_ROOM", roomId: roomId("exam.0") });
          expect(room("exam.0").orientation).toBe(90);
          break;
        case postingMinute + 1:
          await command("refund-upkeep", { type: "DEV_ADD_MONEY" });
          break;
        case postingMinute + 2:
          await command("train-lab", { type: "TRAIN_EMPLOYEE", employeeId: employeeId("lab.1.0") });
          expect(staff("lab.1.0").training).toBeTruthy();
          break;
        case postingMinute + 3:
          await command("build-break-room", { type: "PLACE_ROOM", roomDefinitionId: "room.staff_break", roomId: roomId("break"), x: 3, y: 16, orientation: 0 });
          await command("break-door", { type: "PLACE_DOOR", doorId: doorId("break"), roomId: roomId("break"), side: "east", offset: 1 });
          break;
        case 65:
          await command("refill-water", { type: "REFILL_WATER_COOLER" });
          break;
      }
      const before = state;
      await command(`tick.${minute}`, tickCommand(minute));
      expect([state.facilityTick, state.simulationSpeed]).toEqual([openingTick + minute, 4]);
      if (minute === 34) {
        // A separate funded branch of this accepted Level 4 minute lets the
        // cold projection offer an actual hire while the journal prefix runs
        // into its scheduled funding shortfall.
        cold = gameReducer(state, { type: "DEV_ADD_MONEY", operationId: `${campaignId}.fund-projection` }, context);
      }
      const crossings = state.employees.flatMap(employee => {
        const prior = before.employees.find(row => row.id === employee.id);
        if (!prior || employee.location.x === prior.location.x && employee.location.y === prior.location.y) return [];
        const left = occupiedRoom(before, context, prior.location);
        const entered = occupiedRoom(state, context, employee.location);
        return left === entered ? [] : [{ left, entered }];
      });
      outcomes.push({
        level: state.facilityLevel, cash: state.cashCents,
        underfunded: upcomingOperatingPostingIsUnderfunded(state, context),
        conditions: state.environment.facilityConditionOccurrences.map(row => [row.conditionKey, row.kind, row.occurredAtFacilityTick, row.resolvedAtFacilityTick]),
        progressReceipt: state.alertHumor.guidanceTips.history.find(row => row.targetKey === "advance:3"),
        progressionLock: state.alertHumor.guidanceTips.rootLocks.progression,
        visible: frame.visible,
        crossedOut: crossings.some(crossing => crossing.left), crossedIn: crossings.some(crossing => crossing.entered),
        assignedWork: state.serviceOperations.some(operation => operation.reservedEmployeeIds.length > 0 &&
          !before.serviceOperations.some(prior => prior.id === operation.id && prior.reservedEmployeeIds.length > 0)),
        praised: staff("reception").lastPraisedAtFacilityTick > openingTick,
        trained: staff("lab.1.0").trainingLevel > 1,
        breakFinished: state.employees.some(employee => employee.lastBreakAtFacilityTick === state.facilityTick),
        cleanupAtTick: state.environment.lastLitterCleanupAtTick === state.facilityTick || state.environment.lastEvsRoomCleanupAtTick === state.facilityTick,
        refilled: state.events.some(event => event.type === "water_cooler_refilled" && event.facilityTick === state.facilityTick),
      });
    }
    const data = await store.read(campaignId);
    expect(errors).toEqual([]);
    expect(data.rows).toHaveLength(frames.length);
    for (const [index, row] of data.rows.entries()) {
      expect(row.version).toBe(index + 1);
      expect(row.sha256).toBe(sha256(journalRowText(row)));
      expect(hash(row.delta.patches)).toBe(frames[index].patches);
      frames[index].sealed = row.sha256;
    }
    const recovered = restoreGameEvidenceJournal(initial, data.rows.map(row => row.delta));
    expect(serializeSnapshotState(importGameEvidence(recovered.snapshot, recovered.evidence))).toBe(serializeSnapshotState(state));
    expect(hash(recovered.evidence.records)).toBe(hash(checkpoint.evidence.records));

    const keys = ["guidance", "state", "fsrs", "records", "ids", "patches", "sealed"];
    const exact = Object.fromEntries(keys.map(key => [key, hash(frames.map(frame => [frame.label, frame[key]]))]));
    return { work: probe.ticks, exact, outcomes, cold };
  } finally { probe.stop(); drain.stop(); }
}

let small, large, pins, clinic;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(openingTick * 60_000);
  try {
    small = runSmallClinic();
    clinic = guidanceClinic(2);
    const opening = sha256(serializeSnapshotState(clinic.state));
    pins = pinsByOpening[opening];
    if (!pins) throw Error(`Unrecognized public guidance clinic opening SHA-256 ${opening}`);
    large = await runLargeClinic(clinic.state, clinic.context, clinic.bayY);
  } finally { vi.useRealTimers(); }
}, 60_000);

it.each(inputs)("scales guidance signature %s reads at most linearly on every warmed 4x tick", key => {
  expect(small).toHaveLength(warmTicks);
  expect(large.work).toHaveLength(lastMinute);
  const ratios = small.map((sample, index) => {
    const larger = large.work[index];
    expect(larger.sizes[key]).toBeGreaterThan(sample.sizes[key]);
    if (index > 0) {
      expect(sample.changedRoots * 2).toBeLessThan(sample.roots);
      expect(larger.changedRoots * 2).toBeLessThan(larger.roots);
    }
    // Cross-multiply so integer counts can be compared without rounding.
    return larger.reads[key] * sample.sizes[key] - sample.reads[key] * larger.sizes[key];
  });
  const describe = samples => [...new Set(samples.map(sample => `${sample.reads[key]}/${sample.sizes[key]}`))].join(", ");
  expect(Math.max(...ratios), `reads/items over ${warmTicks} ticks, small ${describe(small)}, large ${describe(large.work.slice(0, warmTicks))}`)
    .toBeLessThanOrEqual(0);
});

it("skips guidance routes when every employee fails a cheap praise guard", () => {
  const largeWarm = large.work.slice(0, warmTicks);
  for (const work of [small, largeWarm]) {
    expect(work.map(tick => tick.canPraise)).toEqual(Array(warmTicks).fill(false));
  }
  const reachable = large.work[warmTicks];
  expect(reachable.canPraise).toBe(true);
  expect(guidance.evaluateGuidanceTipCandidates(large.cold, clinic.context)).toContainEqual(expect.objectContaining({
    id: "tip.staff.praise", action: { kind: "praise_employee", employeeId: employeeId("reception") },
  }));
  const routes = work => [...new Set(work.map(tick => `${tick.routes}/${tick.excludedTrainingRoutes}`))].join(", ");
  expect(Math.max(...small.map(tick => tick.routes), ...largeWarm.map(tick => tick.routes)),
    `route queries per guarded tick (praise-relevant / training excluded), small ${routes(small)}, large ${routes(largeWarm)}`).toBe(0);
});

it("reads directly imported APP room capacity at most once per input in cold Level 4 guidance", () => {
  const reads = vi.spyOn(capacity, "getRoomStaffCapacity");
  const homes = vi.spyOn(capacity, "getAvailableEmployeeHomeRoom");
  try {
    const candidates = guidance.evaluateGuidanceTipCandidates(large.cold, clinic.context);
    expect(large.cold.facilityLevel).toBe(4);
    expect(candidates).toContainEqual(expect.objectContaining({ id: "tip.app.hire", action: expect.objectContaining({ kind: "hire_staff", roleId: "staff.app" }) }));
    const appReads = reads.mock.calls.filter(([, role]) => role === "staff.app");
    const appHomes = homes.mock.calls.filter(([, role]) => role === "staff.app");
    expect(appReads.length, `${appReads.length} direct APP room-capacity reads and ${appHomes.length} APP home selections`).toBeLessThanOrEqual(1);
  } finally { homes.mockRestore(); reads.mockRestore(); }
});

// getAvailableEmployeeHomeRoom invokes getRoomStaffCapacity in the declaring
// module. A spy on the export sees only imports. The total budget needs a
// pure imported capacity reader shared by both call paths so the test can
// pull its calls after one evaluation. Exporting the lexical name alone
// leaves the internal reads invisible.
it.skip("shares APP capacity with home selection (requires an imported capacity reader seam)");

it("keeps guidance eligibility, root locks and visible actions at the stock tick through clinic changes", () => {
  const at = minute => large.outcomes[minute - 1];
  expect(at(2).progressReceipt).toBeUndefined();
  expect(at(3).progressReceipt).toMatchObject({ tipId: "tip.progression.next-step", rootKey: "progression", emittedAtTick: openingTick + 3 });
  expect(at(3).progressionLock).toEqual({ tipId: "tip.progression.next-step", targetKey: "advance:3" });
  expect(at(33).progressionLock).toBeDefined();
  expect(at(34).level).toBe(4);
  expect(at(34).progressionLock).toBeUndefined();
  const { id, emittedAtTick } = at(3).progressReceipt;
  expect(at(3).visible).toContainEqual([id, emittedAtTick, { kind: "level_up", tip: { id: "tip.progression.next-step", targetKey: "advance:3" } }]);
  expect(at(34).visible).toContainEqual([id, emittedAtTick, null]);
  expect(at(postingMinute - 1).underfunded).toBe(true);
  expect(at(postingMinute).cash).toBe(0);
  expect(at(postingMinute).conditions).toContainEqual(["no_cash", "onset", openingTick + postingMinute, null]);
  expect(at(postingMinute + 1).underfunded).toBe(false);
  expect(at(postingMinute + 1).conditions).toContainEqual(["no_cash", "onset", openingTick + postingMinute, openingTick + postingMinute]);
  expect(large.outcomes.slice(warmTicks).some(row => row.crossedOut)).toBe(true);
  expect(large.outcomes.slice(warmTicks).some(row => row.crossedIn)).toBe(true);
  expect(large.outcomes.some(row => row.assignedWork)).toBe(true);
  expect(large.outcomes.some(row => row.praised)).toBe(true);
  expect(large.outcomes.some(row => row.trained)).toBe(true);
  expect(large.outcomes.some(row => row.breakFinished)).toBe(true);
  expect(large.outcomes.some(row => row.cleanupAtTick)).toBe(true);
  expect(large.outcomes.some(row => row.refilled)).toBe(true);
  expect(large.exact.guidance).toBe(pins.guidance);
});

it("matches uncompressed state, FSRS, evidence, patch and sealed row fingerprints across Build Undo", () => {
  const { guidance: _guidance, ...exact } = large.exact;
  const { guidance: _guidancePin, ...expected } = pins;
  expect(exact).toEqual(expected);
});
