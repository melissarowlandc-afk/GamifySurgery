import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { beforeAll, expect, it, vi } from "vitest";
import { createGameEvidenceCheckpoint, importGameEvidence, restoreGameEvidenceJournal } from "@gamify-surgery/game-domain";
// The player config preserves workspace symlinks. Use the worker's package
// path so the spies wrap its actual imports in both Vitest configurations.
import { getRoomSalePreview } from "../../../node_modules/@gamify-surgery/game-domain/src/room-capacity.ts";
import * as selectors from "../../../node_modules/@gamify-surgery/game-domain/src/selectors.ts";
import * as services from "../../../node_modules/@gamify-surgery/game-domain/src/service-operations.ts";
import * as queries from "../../../node_modules/@gamify-surgery/game-domain/src/settledStateQueries.ts";
import { journalRowText, LocalJournalDrain, MemoryJournalStorage } from "../../../apps/player/src/session/localJournal";
import { CloudCacheError } from "../../../apps/player/src/session/cloud/codecCache";
import { OperationalEngineClient } from "../../../apps/player/src/session/cloud/operationalEngineClient";
import { dispatchOperationalEngineRequest } from "../../../apps/player/src/session/cloud/operationalEngineDispatch";
import { OperationalEngineProcessor } from "../../../apps/player/src/session/cloud/operationalEngineProcessor";
import { serializeSnapshotState } from "../../../apps/player/src/session/cloud/snapshotNumberRecovery";
import { createWorkerReceiptReceiver } from "../../../apps/player/src/session/cloud/workerDelivery";
import { LossyWorkerPort } from "../../../apps/player/src/session/cloud/workerDeliveryLossTestSupport";
import { arrivalClinic, campaignId, doorId, employeeId, lastTick, openingMinute, postingTick, roomId, warmTicks }
  from "./scheduled-arrival-capacity.fixture";

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const fingerprint = value => sha256(JSON.stringify(value));
const fsrsBytes = state => JSON.stringify([state.learningHistories, state.reviewIntents]);
const owner = `${campaignId}.writer`;
const campaign = { campaignId, name: "Public scheduled capacity clinic", status: "resumable", createdAtRealMs: 0, updatedAtRealMs: 0,
  tutorial: { guidance: null, introDismissed: true, dailyRoutinePause: null, dailyRoutineTipAcknowledgments: [] } };
const rowFields = { campaign, usageQuestions: [], writerGeneration: owner };

// Each digest covers an ordered timeline of uncompressed hashes. An opening
// must match one of the two complete stock states before the first tick runs.
const release60Opening = "1eda7aa386eab37cc75ffd5648b982d9057efa8e690981b24f10ab94a4993718";
const fsrsTimeline = "b5aaa1182da47d02337595e21cac8378143834df048715ce3977f554d98974fb";
const openingPins = {
  [release60Opening]: {
    outcomes: "a09734a726d0c9508de8f1b508076bfb809dc4227f976d3e7659a30de2e712f9",
    exact: {
      state: "5b204bd637af25f8f8598fb0fdc771d767c3b1713ad849acea20d69ea606c46c",
      fsrs: fsrsTimeline,
      records: "9e735a4dbda6817e619d67ed7196949fdf91ec49518f19050b1fe6fbf9df2f7e",
      ids: "8ceb26fefd0074d5ef7c351f5d0864713aef1e223df2e745603e0aa1c3ab1823",
      patches: "cc690818d79884cc323260faa621b835041d085a8028050df37df0c99b76d668",
      sealed: "076137029a0872ea44887fe7199a06f8f6d8900f4a28a68f55779b1abd3ff1df",
    },
  },
  "47ccc01d047882f79a5e9367c9dc727aa55391748cc277d0399af6340987af4d": {
    outcomes: "fbf0c3ee1d5542574edb6a37a71a6d5e0b8580280ec58c3301d7ebe2d1e862eb",
    exact: {
      state: "68b3c16ddd3936aec9df6798305e9157fdcf2fc34887ee2efda9ab4c48f7a9c5",
      fsrs: fsrsTimeline,
      records: "e4a0f8857264e4e209912d651d98c4d66ee20049ee901d101a63ad405d915364",
      ids: "d4f0ed1245695caea39c8b09c76a1a17d26d053b9a86fc54a053ffb9f6691d12",
      patches: "094edd7047147682cf4a603d595f6562a38ae282a281499f6930cb5188ab463d",
      sealed: "1f416c479a49e7e898284a05ca1f14b6e45d624f4345eff4c0d69e487540c688",
    },
  },
};

function observeArrivalWork(opening, context) {
  let measuring, inServices = false, inCapabilitySelector = false;
  let calibrating = true, capabilityKey;
  const advance = services.advanceServiceOperations;
  const roomOperational = selectors.isRoomOperationalForFacilityWork;
  const currentCapabilities = selectors.getCurrentCapabilities;
  const query = queries.settledStateQuery;
  const spies = [
    vi.spyOn(services, "advanceServiceOperations").mockImplementation((...args) => {
      if (!measuring) return advance(...args);
      measuring.servicePhases++;
      inServices = true;
      try { return advance(...args); } finally { inServices = false; }
    }),
    vi.spyOn(selectors, "isRoomOperationalForFacilityWork").mockImplementation((state, id, context) => {
      if (inServices && !inCapabilitySelector && id === roomId("endoscopy")) measuring.endoscopyRoomChecks++;
      return roomOperational(state, id, context);
    }),
    vi.spyOn(selectors, "getCurrentCapabilities").mockImplementation((...args) => {
      if (inServices) measuring.serviceCapabilityRequests++;
      const prior = inCapabilitySelector;
      inCapabilitySelector = true;
      try { return currentCapabilities(...args); } finally { inCapabilitySelector = prior; }
    }),
    vi.spyOn(queries, "settledStateQuery").mockImplementation((state, context, namespace, key, read) => {
      if (calibrating && capabilityKey === undefined) capabilityKey = namespace;
      if (!measuring || namespace !== capabilityKey) return query(state, context, namespace, key, read);
      return query(state, context, namespace, key, () => {
        // Observe the actual derivation. A settled-query hit never calls read.
        measuring.capabilityBuilds++;
        if (inServices) measuring.serviceCapabilityBuilds++;
        return read();
      });
    }),
  ];
  // Capture the selector's query identity through its public call. No cache
  // namespace, cache key or new implementation is part of the budget.
  currentCapabilities(opening, context);
  calibrating = false;
  return {
    async tick(execute) {
      const work = { servicePhases: 0, endoscopyRoomChecks: 0, serviceCapabilityRequests: 0,
        capabilityBuilds: 0, serviceCapabilityBuilds: 0 };
      measuring = work;
      try { return { result: await execute(), work }; } finally { measuring = undefined; }
    },
    stop() { for (const spy of spies) spy.mockRestore(); },
  };
}

function outcomes(state) {
  return {
    due: state.nextServiceAppointmentTicks, arrivals: state.lastServiceAppointmentTicks,
    operations: state.serviceOperations.map(operation => ({ id: operation.id, line: operation.incomeLineId,
      createdAt: operation.createdAtFacilityTick, status: operation.status, phase: operation.phaseIndex,
      rooms: operation.reservedRoomInstanceIds, employees: operation.reservedEmployeeIds,
      provider: operation.providerReservation, bed: operation.periopBedReservation, waitReason: operation.resourceWaitReason,
      cancelledAt: operation.cancelledAtFacilityTick, cancellationReason: operation.cancellationReason, completedAt: operation.completedAtFacilityTick })),
    income: state.serviceIncomeReceipts,
    walkouts: Object.values(state.encounters).filter(row => row.resolutionReason === "walkout").map(row => row.id),
  };
}

function sample(state, context) {
  const employee = name => state.employees.find(row => row.id === employeeId(name));
  return {
    outcomes: outcomes(state),
    endoscopy: services.getFunctionalScheduledEndoscopyCapacity(state, context),
    ambulatory: services.getFunctionalScheduledAmbulatoryOperationCapacity(state, context),
    capabilities: [...selectors.getCurrentCapabilities(state, context)].sort(),
    orMaintenance: state.rooms.find(room => room.id === roomId("or"))?.maintenance?.status,
    imagingHome: employee("imaging")?.homeRoomInstanceId,
    replacementHome: employee("replacement")?.homeRoomInstanceId,
    training: employee("replacement")?.training?.stage,
    trainingLevel: employee("replacement")?.trainingLevel,
    collectionNotice: employee("collection")?.resignationNotice,
    hasCollectionWorker: Boolean(employee("collection")),
    cashCents: state.cashCents,
  };
}

function withoutUltrasoundCapability(context) {
  const { facility } = context.balanceRelease;
  return { ...context, balanceRelease: { ...context.balanceRelease, facility: { ...facility,
    roomDefinitions: facility.roomDefinitions.map(definition => definition.id === "room.ultrasound" ? {
      ...definition, capabilityIds: definition.capabilityIds.filter(id => id !== "capability.ultrasound_machine"),
    } : definition),
  } } };
}

async function runClinic(opening, context) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  const store = new MemoryJournalStorage();
  const append = store.append.bind(store);
  const retry = [];
  let loseReply = false;
  const appendSpy = vi.spyOn(store, "append").mockImplementation(async (...args) => {
    const [, , from, rows, encoded] = args;
    if (loseReply) retry.push({ from, rows: fingerprint(rows), checksums: encoded?.map(row => row.payload.uncompressedSha256) });
    const through = await append(...args);
    if (loseReply && retry.length === 1) throw new CloudCacheError("timeout");
    return through;
  });

  const work = [];
  const samples = [];
  const steps = [];
  const errors = [];
  const checkpoint = createGameEvidenceCheckpoint(opening);
  let client, drain, probe;
  try {
    const seed = { ...rowFields, checkpoint, source: null, confirmed: null,
      snapshotPolicy: { lineage: { branchId: campaignId, sequence: 0, parents: [] } } };
    const head = await store.bind(campaignId, owner, null, seed, fingerprint(seed));
    const processor = new OperationalEngineProcessor();
    const port = new LossyWorkerPort(post => createWorkerReceiptReceiver(post, request => {
      queueMicrotask(() => dispatchOperationalEngineRequest(processor, request, post));
    }));
    const ready = OperationalEngineClient.create({ checkpoint, context, visibleState: opening, atRealMs: 0, snapshotOnly: true }, () => port);
    port.announceReady();
    client = await ready;
    drain = new LocalJournalDrain(store, campaignId, owner, head.highWater, error => errors.push(error.reason), rows => client.hashJournalRows(rows));
    probe = observeArrivalWork(opening, context);

    async function admit(label, result, tick = false) {
      expect(result.replayed, label).toBe(false);
      expect(result.delta, label).not.toBeNull();
      drain.acceptAdmitted({ ...rowFields, delta: result.delta }, tick, tick);
      if (loseReply) {
        expect(await drain.drain(), "lost acknowledgement").toBe(false);
        expect((await store.head(campaignId)).highWater).toBe(drain.committed + 1);
      }
      expect(await drain.drain(), label).toBe(true);
      loseReply = false;
      steps.push({ label, state: sha256(serializeSnapshotState(result.state)),
        fsrs: sha256(fsrsBytes(result.state)), records: fingerprint(result.delta.records),
        ids: fingerprint(result.delta.records.map(record => record.id)), patches: fingerprint(result.delta.patches) });
    }

    async function command(label, fields, overrides) {
      const operationId = `${campaignId}.${label}`;
      const execute = () => client.execute({ ...fields, operationId }, overrides);
      const tick = fields.type === "ADVANCE_TICK";
      let result;
      if (tick && work.length < warmTicks) {
        const observed = await probe.tick(execute);
        result = observed.result;
        work.push(observed.work);
      } else result = await execute();
      const receipt = result.state.operationReceipts[operationId];
      expect(receipt?.status, `${label}: ${receipt?.message}`).toBe("applied");
      await admit(label, result, tick);
      return result.state;
    }

    const tick = async (minute, overrides) => {
      const state = await command(`tick.${minute}`, { type: "ADVANCE_TICK",
        advancedAtRealMs: openingMinute * 60_000 + minute * 250 }, overrides);
      expect(state.facilityTick).toBe(openingMinute + minute);
      samples.push(sample(state, overrides ?? context));
    };
    const hire = (label, role, name) => command(label, { type: "HIRE_STAFF", staffRoleDefinitionId: `staff.${role}`,
      employeeId: employeeId(name), displayName: `Test ${name}` });

    for (let minute = 1; minute <= lastTick; minute++) {
      switch (minute) {
        case 33:
          await command("move-xray", { type: "MOVE_ROOM", roomId: roomId("xray"), x: 17, y: 8 });
          break;
        case 34:
          await command("restore-xray", { type: "MOVE_ROOM", roomId: roomId("xray"), x: 8, y: 8 });
          break;
        case 35:
          await command("remove-xray-door", { type: "REMOVE_DOOR", doorId: doorId("xray") });
          await hire("hire-repairer", "repair_person", "repairer");
          break;
        case 36:
          await command("restore-xray-door", { type: "PLACE_DOOR", roomId: roomId("xray"), doorId: doorId("xray"), side: "west", offset: 1 });
          break;
        case 38:
          loseReply = true; // Lose acknowledgement of a real append containing arrivals.
          break;
        case 40: {
          const sale = getRoomSalePreview(client.state, roomId("ultrasound"), context);
          expect(sale).not.toBeNull();
          await command("sell-ultrasound", { type: "SELL_ROOM", roomId: roomId("ultrasound"), saleConfirmationToken: sale.confirmationToken });
          break;
        }
        case 41:
          await command("fire-imaging", { type: "FIRE_EMPLOYEE", employeeId: employeeId("imaging") });
          break;
        case 42:
          await hire("hire-imaging", "imaging_technician", "replacement");
          break;
        case 43: {
          const target = await command("pause-undo", { type: "SET_PAUSED", paused: true });
          const placed = await command("build", { type: "PLACE_ROOM", roomId: roomId("undo"), roomDefinitionId: "room.hallway", x: 17, y: 27 });
          expect(placed.rooms.some(room => room.id === roomId("undo"))).toBe(true);
          const undone = await client.undo(target, `${campaignId}.undo`);
          expect(serializeSnapshotState(undone.state)).toBe(serializeSnapshotState(target));
          expect(undone.delta.records.some(record => record.kind === "build-reversion" && record.value.revertedOperationId === `${campaignId}.build`)).toBe(true);
          await admit("undo", undone);
          await command("resume-undo", { type: "SET_PAUSED", paused: false });
          break;
        }
        case 52:
          await command("train-imaging", { type: "TRAIN_EMPLOYEE", employeeId: employeeId("replacement") });
          break;
        case 86:
          await command("accept-collection-before-posting", { type: "START_SERVICE_OPERATION", incomeLineId: "income.collection", actorKind: "visitor" });
          break;
        case postingTick + 1:
          await command("restore-funding", { type: "DEV_ADD_MONEY" });
          break;
      }
      await tick(minute, minute === 36 ? withoutUltrasoundCapability(context) : undefined);
    }
    const data = await store.read(campaignId);
    expect(data.rows).toHaveLength(steps.length);
    const sealed = data.rows.map((row, index) => {
      expect(row.version).toBe(index + 1);
      expect(row.sha256).toBe(sha256(journalRowText(row)));
      expect(fingerprint(row.delta.patches)).toBe(steps[index].patches);
      return row.sha256;
    });
    const restored = restoreGameEvidenceJournal(checkpoint, data.rows.map(row => row.delta));
    const recoveredState = importGameEvidence(restored.snapshot, restored.evidence);
    expect(isDeepStrictEqual(recoveredState, client.state), "recovered playable state").toBe(true);
    expect(fingerprint(restored.evidence.records)).toBe(fingerprint(client.recoveryCheckpoint.evidence.records));
    const digest = key => fingerprint(steps.map(step => [step.label, step[key]]));
    const exact = { state: digest("state"), fsrs: digest("fsrs"), records: digest("records"), ids: digest("ids"),
      patches: digest("patches"), sealed: fingerprint(sealed) };
    return { work, samples, exact, outcomeHash: fingerprint(samples.map(row => row.outcomes)), retry, errors };
  } finally {
    probe?.stop();
    drain?.stop();
    client?.dispose();
    appendSpy.mockRestore();
    vi.useRealTimers();
  }
}

let opening, run, pins, openingHash;
beforeAll(async () => {
  const { state, context } = arrivalClinic();
  opening = state;
  openingHash = sha256(serializeSnapshotState(opening));
  pins = openingPins[openingHash];
  if (!pins) throw new Error(`Unrecognized synthetic clinic opening SHA-256 ${openingHash}`);
  run = await runClinic(opening, context);
});

function stableWarmPrefix() {
  const warm = run.samples.slice(0, warmTicks);
  expect(warm).toHaveLength(warmTicks);
  expect(run.work.map(row => row.servicePhases)).toEqual(Array(warmTicks).fill(1));
  const installed = ({ endoscopy, ambulatory, capabilities, outcomes }) => [endoscopy, ambulatory, capabilities, outcomes.due];
  expect(warm.map(installed)).toEqual(Array(warmTicks).fill(installed(warm[0])));
  expect(warm[0].endoscopy).toBeGreaterThan(0);
  expect(Object.keys(warm[0].outcomes.due)).toEqual(expect.arrayContaining([
    "income.endoscopy", "income.advanced_endoscopy", "income.ambulatory_operation", "income.ultrasound", "income.xray", "income.collection",
  ]));
  expect(warm.every(row => row.outcomes.operations.length === 0)).toBe(true);
}

it("checks the shared Endoscopy room at most once per unchanged scheduled-eligibility minute", () => {
  stableWarmPrefix();
  const checks = run.work.map(row => row.endoscopyRoomChecks);
  expect(Math.max(...checks), `${checks.length} ticks, room checks per tick ${[...new Set(checks)]}`).toBeLessThanOrEqual(1);
});

it("builds installed capabilities at most once per unchanged scheduled-eligibility minute", () => {
  stableWarmPrefix();
  const builds = run.work.map(row => row.serviceCapabilityBuilds);
  expect(Math.max(...builds), `${builds.length} ticks, full builds per scheduled phase ${[...new Set(builds)]}; ` +
    `selector requests per scheduled phase ${[...new Set(run.work.map(row => row.serviceCapabilityRequests))]}; ` +
    `${[...new Set(run.work.map(row => row.capabilityBuilds))]} full builds per reducer tick across all phases`).toBeLessThanOrEqual(1);
});

// The scheduler calls its module-local scheduledLineCapacity and functional
// Endoscopy/OR helpers lexically. Exporting the local name alone won't expose
// these calls. Pull spy counts from an imported pure
// deriveInstalledScheduledCapacity(state, context, requirement), returning the
// value for one distinct installed requirement on a cold calculation.
it.skip("derives installed capacity at most once per input set (requires an imported cold capacity materializer)");

const at = minute => run.samples[minute - 1];
const operations = (minute, line) => at(minute).outcomes.operations.filter(operation => operation.line === line);
const due = (minute, line) => at(minute).outcomes.due[line];

it("matches stock scheduled arrivals, reservations, departures and capacity-dependent outcomes on every tick", () => {
  const xray = "income.xray", ultrasound = "income.ultrasound", ambulatory = "income.ambulatory_operation";
  // Moving the X-ray room and then removing its door each clear the live clock.
  expect([32, 33, 34, 35, 36].map(minute => due(minute, xray))).toEqual([
    openingMinute + 58, undefined, openingMinute + 58, undefined, openingMinute + 58,
  ]);
  expect([35, 36, 37, 40].map(minute => due(minute, ultrasound))).toEqual([
    openingMinute + 70, undefined, openingMinute + 70, undefined,
  ]);
  // The room sale reassigns the technician, firing clears the X-ray schedule,
  // and hiring the replacement restores it before that worker goes to training.
  expect(at(40).imagingHome).toBe(roomId("xray"));
  expect(at(41).imagingHome).toBeUndefined();
  expect(due(41, xray)).toBeUndefined();
  expect(at(42).replacementHome).toBe(roomId("xray"));
  expect(due(42, xray)).toBe(openingMinute + 58);
  expect(at(52).training).toBe("queued");
  expect(at(68).training).toBe("training");
  expect(operations(68, xray)[0]).toMatchObject({ status: "waiting_for_resources", employees: [] });
  expect(at(127)).toMatchObject({ training: "returning", trainingLevel: 2 });
  expect(at(137).training).toBeUndefined();
  expect(operations(128, xray)[0]).toMatchObject({ status: "leaving", cancelledAt: openingMinute + 128 });
  expect(operations(140, xray)[0]?.status).toBe("cancelled");

  // Maintenance crosses its deadline and repairs finish inside the reducer.
  expect(at(33)).toMatchObject({ orMaintenance: "out_of_service", ambulatory: 0 });
  expect(due(33, ambulatory)).toBeUndefined();
  expect(at(85).orMaintenance).toBe("out_of_service");
  expect(at(86)).toMatchObject({ orMaintenance: "operational", ambulatory: 1 });
  expect(operations(86, ambulatory)[0]?.createdAt).toBe(openingMinute + 86);
  expect(at(38).outcomes.operations.map(({ line, createdAt }) => [line, createdAt])).toEqual([
    ["income.app_consult", openingMinute + 38], ["income.endoscopy", openingMinute + 38],
  ]);
  expect(operations(50, "income.advanced_endoscopy")[0]?.createdAt).toBe(openingMinute + 50);
  expect(operations(96, "income.endoscopy")[0]?.bed?.roomInstanceId).toBe(roomId("recovery"));
  expect(run.outcomeHash).toBe(pins.outcomes);
});

it("blocks a due arrival at the unpaid cutoff and preserves stock handling of the earlier queue", () => {
  const collection = "income.collection";
  const cutoff = openingMinute + postingTick;
  expect(due(postingTick - 1, collection)).toBe(cutoff);
  expect(operations(postingTick - 1, collection)).toEqual([
    expect.objectContaining({ createdAt: openingMinute + 85, status: "waiting_for_resources", employees: [] }),
  ]);
  expect(at(postingTick).cashCents).toBe(0);
  expect(due(postingTick, collection)).toBeUndefined();
  expect(at(postingTick + 1).cashCents).toBeGreaterThan(0);
  const stock = openingHash === release60Opening
    ? { hasCollectionWorker: false, collectionNotice: undefined, reserved: [] }
    : { hasCollectionWorker: true, collectionNotice: [cutoff, 2], reserved: [employeeId("collection")] };
  expect(at(postingTick).hasCollectionWorker).toBe(stock.hasCollectionWorker);
  expect(at(postingTick).collectionNotice).toEqual(stock.collectionNotice);
  expect(operations(postingTick, collection)).toEqual([
    expect.objectContaining({ createdAt: openingMinute + 85, employees: stock.reserved }),
  ]);
});

it("matches stock state, FSRS, evidence IDs and records, patches and sealed rows through Build Undo", () => {
  expect(opening.simulationSpeed).toBe(4);
  expect(opening.reviewIntents).toHaveLength(1);
  expect(run.samples).toHaveLength(lastTick);
  expect(run.exact).toEqual(pins.exact);
});

it("retries the exact sealed arrival row after its committed acknowledgement is lost", () => {
  expect(run.errors).toEqual(["timeout"]);
  expect(run.retry).toHaveLength(2);
  expect(run.retry[0].checksums).toHaveLength(1);
  expect(run.retry[1]).toEqual(run.retry[0]);
});
