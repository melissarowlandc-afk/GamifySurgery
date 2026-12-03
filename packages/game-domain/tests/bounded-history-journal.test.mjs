import { createHash } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { createGameEvidenceCheckpoint, restoreGameEvidenceJournal } from "@gamify-surgery/game-domain";
import * as journalEncoding from "../../../apps/player/src/session/journalEncoding";
import { journalRowText, LocalJournalDrain, MemoryJournalStorage } from "../../../apps/player/src/session/localJournal";
import { CloudCacheError } from "../../../apps/player/src/session/cloud/codecCache";
import { decompressCloudText } from "../../../apps/player/src/session/cloud/codecCompression";
import { prepareJournalInWorker } from "../../../apps/player/src/session/cloud/journalCodec";
import { OperationalEngineClient } from "../../../apps/player/src/session/cloud/operationalEngineClient";
import { dispatchOperationalEngineRequest } from "../../../apps/player/src/session/cloud/operationalEngineDispatch";
import { OperationalEngineProcessor } from "../../../apps/player/src/session/cloud/operationalEngineProcessor";
import { encodeCloudSnapshot, loadCloudSnapshot } from "../../../apps/player/src/session/cloud/snapshotCodec";
import { createWorkerReceiptReceiver } from "../../../apps/player/src/session/cloud/workerDelivery";
import { LossyWorkerPort } from "../../../apps/player/src/session/cloud/workerDeliveryLossTestSupport";
import { bucketCount, campaignId, journalClinic, openingMinute, tickCommands } from "./bounded-history-journal.fixture";

const owner = `${campaignId}.writer`;
const campaign = { campaignId, name: "Public bounded receipt history", status: "resumable", createdAtRealMs: 0, updatedAtRealMs: 0,
  tutorial: { guidance: null, introDismissed: true, dailyRoutinePause: null, dailyRoutineTipAcknowledgments: [] } };
const lineage = { branchId: campaignId, sequence: 0, parents: [] };
const rowFields = { campaign, usageQuestions: [], writerGeneration: owner };
const historyPath = ["historyCompaction", "outsideReadReceipts"];
const wholeArrayOverhead = 160;
const smallEditByteBudget = 180; // Two scalar writes in release 59.
const jsonCallsPerRow = 2;
const encodeCallsPerRow = 1;

// The shared tree adopts a staff welfare epoch during the staff-free warmup.
// The release 59 opening and save pins omit that one stable field. The staffed
// segment never crosses a pay boundary or schedules welfare or departure work.
const openingPins = {
  "1ca5f42da698e2b1485feef45060a91c17b890f90843d569f8db4c7f4fe45d96": {
    recovered: "aa53618865d25957064a52def4c490c7160dfcd868ac7cd8b91a715d76fd3524",
    format3: "aecbf2e87c40e0606555ea643271ab5ec156186cc0d2637872e5d2ef09f48df7",
  },
  "39bc1b39db851a1506a4d0d29c6d824dae0ce43d927ca9412bb6af67683debd7": {
    recovered: "7941080f08509f8e477ce39067235a926831243f6a2253cd4b0e434c77e55652",
    format3: "cfc7fb1bba2bf4ae71225c9bbd9712ba1b99ba2abac95e8c749acd9356ee748a",
  },
};
const controlPins = {
  records: "42ccce1434a6f7954a2866079eacc85d29a6fa00b35976af0edce07d397b4a92",
  ids: "8269d6cfbf42bba01d556f82ad2aaefb047b7e77b49242960ba2da3d3945c3ea",
  commands: "f8db27669f1251b37d56d28fa0d338417e3d211968de33b882edf436fead6d1a",
  fsrs: "eb4bd6dffd9cbd2cb46eb172861bd887f9cf059124d70068f84466bfc1c4ce97",
};
// Patch offset, row SHA-256, and SHA-256 of the full uncompressed sealed row.
// Each pair is shared across the two openings. No zlib metadata is pinned.
const releasedRowPins = [
  [116, "3e66ece1427aedcfb35bc074f432ab70bce8885651af7bc5d55487616cd80539", "ca5fffd99edce641eefba51c4634a29ab1b379ed91ec2d9a05c11028ab84e98b"],
  [78, "9404b51c0390f936306c74d58494764328ac34258125e7a6310d133a06f084d7", "d03f2bd85065696d899c5022f04e717db78a4d7685f119590eebfa7097bc2617"],
  [78, "7cf1eb3d3c79477a6186fa594224fee8a70a6a71b7cdd8a44a0f36d30bc9969c", "cb7ccd4d6bcfcc3e1589d287765d347bff0f694cc1c1b399a786184e4f990c8f"],
  [78, "6bdf3aee9f895713a6039a63c35016942a6fa53f067d78a6c189152609a7de63", "bfcb215e24ca6a94b3a969d2a31af150a4a2bb4ce8fac867071decf62768b151"],
  [78, "e67ae683a77b24fe2748267639c427afdfae47cf7a830e982f842f779fb7988c", "a1be23078580fdc1598a92d13b612078a1919c67b332d9999c13d9ef2deca9d8"],
  [78, "56fcbae9cfe8b3976d8b84731d785afccaee5297a9a381b0333591a0aec8ae5f", "e63ccd7bdcb763ccec73347cd717479748f0d5804591cce2095bc6319387fc85"],
  [78, "0c48273779198aa2bb17f97df55e100160cea92ad43ffc2d2dccc8b3bfd0a471", "e1ff29541793009de6c553abadb658fbc600f80e90ad024425cb879ff9f9aca4"],
];

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const fingerprint = value => sha256(JSON.stringify(value));
const bytes = value => Buffer.byteLength(JSON.stringify(value), "utf8");
const buckets = state => state.historyCompaction.outsideReadReceipts;
const fsrsBytes = state => JSON.stringify([state.learningHistories, state.reviewIntents]);
const coversHistory = patch => Array.isArray(patch?.path) && (!patch.path.length || patch.path[0] === historyPath[0]);
const historyPatches = row => row.delta.patches.filter(coversHistory);
const sameBytes = (actual, control, message) => expect(actual === control, message).toBe(true);

async function openClient(checkpoint, state) {
  const processor = new OperationalEngineProcessor();
  const port = new LossyWorkerPort(post => createWorkerReceiptReceiver(post, request => {
    queueMicrotask(() => dispatchOperationalEngineRequest(processor, request, post));
  }));
  const client = OperationalEngineClient.create({ checkpoint, visibleState: state, atRealMs: 0, snapshotOnly: true }, () => port);
  port.announceReady();
  return client;
}

async function bindOpening(store, opening) {
  const seed = { checkpoint: createGameEvidenceCheckpoint(opening), campaign, source: null, confirmed: null,
    usageQuestions: [], writerGeneration: owner, snapshotPolicy: { lineage } };
  const head = await store.bind(campaignId, owner, null, seed, fingerprint(seed));
  return { seed, head };
}

function observeAppends(store, intercept) {
  const attempts = [];
  const append = store.append.bind(store);
  const spy = vi.spyOn(store, "append").mockImplementation(async (...args) => {
    const [, , from, rows, envelopes] = args;
    attempts.push(structuredClone({ from, rows, envelopes }));
    if (intercept && attempts.length === 1) return intercept(() => append(...args));
    return append(...args);
  });
  return { attempts, spy, append };
}

function admit(drain, result, clock = false) {
  expect(result.replayed).toBe(false);
  expect(result.delta).not.toBeNull();
  drain.acceptAdmitted({ ...rowFields, delta: result.delta }, clock, clock);
}

async function envelopeIdentity(row, envelope) {
  expect(journalEncoding.isEncodedJournalValue(envelope)).toBe(true);
  expect([envelope.version, envelope.journalEncoding, envelope.payload.encoding]).toEqual([row.version, "gzip-json-v1", "gzip"]);
  const text = JSON.stringify(row);
  expect(row.sha256).toBe(sha256(journalRowText(row)));
  expect(envelope.payload.uncompressedBytes).toBe(Buffer.byteLength(text, "utf8"));
  expect(envelope.payload.uncompressedSha256).toBe(sha256(text));
  sameBytes(JSON.stringify(await journalEncoding.decodeJournalValue(envelope)), text, `decoded envelope at row ${row.version}`);
  return [row.sha256, envelope.payload.uncompressedSha256];
}

// Count the real worker's row serialization passes and any standalone history
// or patch-list JSON passed to the native serializer, during admission AND seal.
// Recognize row calls by shape so the spy never forces a lazy patches getter.
async function observeSerialization(admitAndSeal) {
  const counts = { row: 0, history: 0, encode: 0 };
  const stringify = JSON.stringify;
  const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
    const patches = Object.getOwnPropertyDescriptor(value ?? {}, "patches")?.value;
    if (value?.campaign?.campaignId === campaignId && Number.isInteger(value.version) && value.delta) counts.row++;
    else if (coversHistory(value) || value?.outsideReadReceipts || value?.historyCompaction?.outsideReadReceipts ||
      Array.isArray(patches) && patches.some(coversHistory) ||
      Array.isArray(value) && (value.some(coversHistory) ||
        Array.isArray(value[0]) && value[0].length === 3 && value[0].every(Number.isInteger))) counts.history++;
    return stringify(value, ...args);
  });
  const encodeSpy = vi.spyOn(journalEncoding, "encodeJournalValue");
  try {
    const result = await admitAndSeal();
    counts.encode = encodeSpy.mock.calls.length;
    return { result, counts };
  } finally {
    stringifySpy.mockRestore();
    encodeSpy.mockRestore();
  }
}

async function sealSingleTicks(opening) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  const store = new MemoryJournalStorage();
  const { attempts, spy } = observeAppends(store);
  let client, drain;
  try {
    const { seed, head } = await bindOpening(store, opening);
    client = await openClient(seed.checkpoint, opening);
    drain = new LocalJournalDrain(store, campaignId, owner, head.highWater, () => {}, rows => client.hashJournalRows(rows));
    const ticks = [];
    for (const command of tickCommands) {
      const { result, counts } = await observeSerialization(async () => {
        const admitted = await client.execute(command);
        admit(drain, admitted, true);
        expect(await drain.drain()).toBe(true);
        return admitted;
      });
      ticks.push({ state: result.state, head: result.head, records: result.delta.records, counts });
    }
    expect(attempts.map(({ from, rows }) => [from, ...rows.map(row => row.version)]))
      .toEqual(tickCommands.map((_, index) => [index, index + 1]));
    const data = await store.read(campaignId);
    const envelopes = attempts.flatMap(attempt => attempt.envelopes);
    return { data, ticks, envelopes };
  } finally {
    drain?.stop();
    client?.dispose();
    spy.mockRestore();
    vi.useRealTimers();
  }
}

// Recreate just the retired release encoding for these fixed-length triples.
// The checked row/envelope fingerprints bind the surrounding patch order and
// evidence too, without keeping a large copy of the old patch ledger.
function releasedRows(opening, ticks, rows) {
  return rows.map((row, index) => {
    const prior = buckets(index ? ticks[index - 1].state : opening);
    const next = buckets(ticks[index].state);
    const positional = next.flatMap((bucket, i) => bucket.flatMap((value, field) =>
      value === prior[i][field] ? [] : [{ path: [...historyPath, String(i), String(field)], present: true, value }]));
    const { fromSequence, fromRecord, head, records } = row.delta;
    const patches = row.delta.patches.filter(patch => !coversHistory(patch));
    const [offset, rowSha256, uncompressedSha256] = releasedRowPins[index];
    patches.splice(offset, 0, ...positional);
    const legacyRow = { ...rowFields, delta: { fromSequence, fromRecord, head, patches, records }, version: row.version };
    const sealed = { ...legacyRow, sha256: sha256(journalRowText(legacyRow)) };
    expect([sealed.sha256, fingerprint(sealed)], `release 59 row ${row.version}`).toEqual([rowSha256, uncompressedSha256]);
    return sealed;
  });
}

async function recover(data, rows) {
  const through = rows.at(-1)?.version ?? data.head.snapshotThrough;
  const restored = await prepareJournalInWorker({ data: { ...data, head: { ...data.head, highWater: through }, rows }, local: true, encode: false });
  expect(restored.through).toBe(through);
  expect(restored.snapshotOnly).toBe(true);
  return restored;
}

async function save(state, sequence) {
  const encoded = await encodeCloudSnapshot({ state, campaign, lineage: { ...lineage, sequence } });
  return { encoded, text: await decompressCloudText(encoded.snapshot) };
}

let opening, pins, run, legacy, packedLegacy;
beforeAll(async () => {
  opening = journalClinic();
  const openingHash = fingerprint(opening);
  pins = openingPins[openingHash];
  if (!pins) throw Error(`Unrecognized synthetic clinic opening SHA-256 ${openingHash}`);
  expect(opening.simulationSpeed).toBe(4);
  expect(opening.reviewIntents).toHaveLength(1);
  run = await sealSingleTicks(opening);
  legacy = releasedRows(opening, run.ticks, run.data.rows);
  packedLegacy = await Promise.all(legacy.slice(0, 2).map(async row => ({ ...await journalEncoding.encodeJournalValue(row), version: row.version })));
});

it("bounds the UTF-8 bytes of a newly sealed turnover by the final history array plus framing", () => {
  const measures = run.data.rows.slice(1).map((row, index) => {
    const before = buckets(run.ticks[index].state), after = buckets(run.ticks[index + 1].state);
    expect(before).toHaveLength(bucketCount);
    expect(after).toHaveLength(bucketCount);
    expect(after.slice(0, -1)).toEqual(before.slice(1));
    expect(after.at(-1)[0]).toBe(before.at(-1)[0] + 1);
    const patches = historyPatches(row);
    expect(patches.length).toBeGreaterThan(0);
    return { tick: run.ticks[index + 1].state.facilityTick, patches: patches.length, bytes: bytes(patches),
      limit: bytes(after) + wholeArrayOverhead };
  });
  expect(measures.filter(row => row.bytes > row.limit), "history patch count and UTF-8 bytes per turnover").toEqual([]);
});

it("preserves the small in-place receipt edit budget at the same large array length", () => {
  const before = buckets(opening), after = buckets(run.ticks[0].state);
  expect(before).toHaveLength(bucketCount);
  expect(after).toHaveLength(bucketCount);
  expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
  expect(after.at(-1).slice(0, 2)).toEqual([before.at(-1)[0], before.at(-1)[1] + 1]);
  const patches = historyPatches(run.data.rows[0]);
  expect(patches.length).toBeGreaterThan(0);
  expect(bytes(patches)).toBeLessThanOrEqual(smallEditByteBudget);
});

it("recovers the same released and mixed suffix bytes at every tick and keeps the canonical live format-3 save", async () => {
  const { data, ticks, envelopes } = run;
  const audit = { recovered: [], format3: [], records: [], ids: [], commands: [] };
  expect(data.head.schemaVersion).toBe(1);
  expect(data.head.snapshotFormat).toBe(3);
  const liveRecords = [...data.snapshot.seed.checkpoint.evidence.records];
  for (const [index, tick] of ticks.entries()) {
    const through = index + 1;
    const row = data.rows[index];
    expect(row.version).toBe(through);
    expect(Object.keys(row.delta).sort()).toEqual(["fromRecord", "fromSequence", "head", "patches", "records"]);
    expect(tick.state.facilityTick).toBe(openingMinute + through);
    expect(tick.state.operationReceipts[tickCommands[index].operationId]?.status).toBe("applied");
    await envelopeIdentity(row, envelopes[index]);
    const current = data.rows.slice(0, through);
    const stock = legacy.slice(0, through);
    const mixed = [...stock.slice(0, 2), ...current.slice(2)];
    const original = await recover(data, stock);
    const actual = await recover(data, current);
    const combined = await recover(data, mixed);
    const stockRecords = original.seed.checkpoint.evidence.records;
    liveRecords.push(...tick.records);
    sameBytes(JSON.stringify(stockRecords), JSON.stringify(liveRecords), `ordered live evidence at tick ${through}`);
    const releasedReader = restoreGameEvidenceJournal(data.snapshot.seed.checkpoint, mixed.map(entry => entry.delta));
    sameBytes(JSON.stringify(releasedReader), JSON.stringify(combined.seed.checkpoint), `released reader and recovery codec at tick ${through}`);

    const controlSave = await save(original.state, through);
    const liveSave = await save(tick.state, tick.head.sequence);
    sameBytes(liveSave.text, controlSave.text, `canonical live and recovered format-3 at tick ${through}`);
    sameBytes(fsrsBytes(tick.state), fsrsBytes(opening), `live FSRS at tick ${through}`);
    for (const [label, recovered] of [["new", actual], ["mixed", combined]]) {
      const checkpoint = recovered.seed.checkpoint;
      expect(checkpoint.snapshot.head).toEqual(tick.head);
      sameBytes(JSON.stringify(recovered.state), JSON.stringify(original.state), `${label} recovered state at tick ${through}`);
      sameBytes(JSON.stringify(checkpoint.evidence.records), JSON.stringify(stockRecords), `${label} evidence at tick ${through}`);
      sameBytes(fsrsBytes(recovered.state), fsrsBytes(opening), `${label} FSRS cards, review logs and intents at tick ${through}`);
      sameBytes((await save(recovered.state, checkpoint.snapshot.head.sequence)).text, controlSave.text,
        `${label} recovered format-3 at tick ${through}`);
    }
    const transitions = stockRecords.filter(record => record.kind === "transition");
    expect(transitions.map(record => [record.value.sequence, record.value.command]))
      .toEqual(tickCommands.slice(0, through).map((command, i) => [i + 1, command]));
    audit.recovered.push(fingerprint(original.state));
    audit.format3.push(sha256(controlSave.text));
    audit.records.push(fingerprint(stockRecords));
    audit.ids.push(fingerprint(stockRecords.map(record => record.id)));
    audit.commands.push(fingerprint(transitions.map(record => record.value.command)));
    if (through === ticks.length) {
      const { encoded } = controlSave;
      const loaded = await loadCloudSnapshot({ snapshot: encoded.snapshot, lineage: encoded.lineage, revision: "1",
        expectedRevision: "1", expectedCampaignId: campaignId });
      expect(loaded.state).toEqual(original.state);
    }
  }
  expect({ ...Object.fromEntries(Object.entries(audit).map(([key, timeline]) => [key, fingerprint(timeline)])),
    fsrs: sha256(fsrsBytes(opening)) }).toEqual({ ...pins, ...controlPins });
});

it.each([false, true])("retries the identical sealed bytes with another tick in flight (ack lost: %s), then can undo a build", async lostAck => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  const store = new MemoryJournalStorage();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let client, drain, appends, firstCommit;
  try {
    const { head } = await bindOpening(store, opening);
    const oldPrefix = legacy.slice(0, 2);
    await store.append(campaignId, owner, head.highWater, oldPrefix, packedLegacy);
    const oldData = await store.read(campaignId);
    const oldRecovery = await recover(oldData, oldData.rows);
    const originalOldBytes = JSON.stringify(oldData.rows);
    appends = observeAppends(store, async commit => {
      entered.resolve();
      await release.promise;
      if (!lostAck) store.fault = "before-commit";
      await commit();
      throw new CloudCacheError("timeout"); // The durable write completed and its acknowledgement was lost.
    });
    client = await openClient(oldRecovery.seed.checkpoint, oldRecovery.state);
    const seal = vi.fn(rows => client.hashJournalRows(rows));
    const errors = [];
    drain = new LocalJournalDrain(store, campaignId, owner, oldData.head.highWater, error => errors.push(error.reason), seal);
    for (const command of tickCommands.slice(2, 4)) admit(drain, await client.execute(command), true);
    firstCommit = drain.drain();
    const outcome = await Promise.race([entered.promise.then(() => "append"), firstCommit.then(() => "drained")]);
    expect(outcome).toBe("append");
    expect(drain.committing).toBe(true);
    admit(drain, await client.execute(tickCommands[4]), true);
    release.resolve();
    expect(await firstCommit).toBe(false);
    expect(errors).toEqual([lostAck ? "timeout" : "transaction"]);
    expect(drain.committed).toBe(2);
    expect((await store.head(campaignId)).highWater).toBe(lostAck ? 3 : 2);
    if (lostAck) {
      const committed = await store.read(campaignId);
      const row = committed.rows.at(-1);
      await envelopeIdentity(row, appends.attempts[0].envelopes[0]);
      // A redundant write still replays to the same state. Its different bytes
      // must conflict at the version whose acknowledgement was lost.
      const alternate = { ...row, delta: { ...row.delta, patches: [...row.delta.patches,
        { path: ["facilityTick"], present: true, value: openingMinute + 4 }] } };
      alternate.sha256 = sha256(journalRowText(alternate));
      const original = await recover(committed, committed.rows);
      const rewritten = await recover(committed, [...committed.rows.slice(0, -1), alternate]);
      sameBytes(JSON.stringify(rewritten.state), JSON.stringify(original.state), "alternate row replays to the same committed state");
      await expect(appends.append(campaignId, owner, 2, [alternate])).rejects.toMatchObject({ reason: "conflict" });
    }
    expect(await drain.drain()).toBe(true);
    const { attempts } = appends;
    expect(attempts.map(({ from, rows }) => [from, ...rows.map(row => row.version)])).toEqual([[2, 3], [2, 3], [3, 4]]);
    expect(seal.mock.calls.map(([rows]) => rows.map(row => row.version))).toEqual([[3], [4]]);
    sameBytes(JSON.stringify(attempts[1]), JSON.stringify(attempts[0]), "exact retry row and same-process compressed envelope");

    const data = await store.read(campaignId);
    sameBytes(JSON.stringify(data.rows.slice(0, 2)), originalOldBytes, "older committed row bytes across the retry");
    for (const [index, row] of data.rows.slice(0, 2).entries()) {
      expect(await envelopeIdentity(row, packedLegacy[index])).toEqual(releasedRowPins[index].slice(1));
    }
    for (const [index, attempt] of attempts.entries()) {
      const row = data.rows[attempt.rows[0].version - 1];
      await envelopeIdentity(row, attempt.envelopes[0]);
      expect([row.delta.fromSequence, row.delta.head.sequence]).toEqual(index === 2 ? [4, 5] : [2, 4]);
    }
    const target = await client.execute({ type: "SET_PAUSED", paused: true, operationId: `${campaignId}.pause` });
    admit(drain, target);
    const build = { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: `${campaignId}.undo-hall`,
      x: 39, y: 27, orientation: 0, operationId: `${campaignId}.build` };
    const built = await client.execute(build);
    admit(drain, built);
    expect(built.state.rooms.some(room => room.id === build.roomId)).toBe(true);
    const undoId = `${campaignId}.undo`;
    const undone = await client.undo(target.state, undoId);
    admit(drain, undone);
    expect(undone.state).toEqual(target.state);
    expect(await drain.drain()).toBe(true);
    const finalData = await store.read(campaignId);
    expect(finalData.rows.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    sameBytes(JSON.stringify(finalData.rows.slice(0, data.rows.length)), JSON.stringify(data.rows), "committed prefix across Build Undo");
    const final = await recover(finalData, finalData.rows);
    const records = final.seed.checkpoint.evidence.records;
    expect(records.filter(record => record.kind === "build-reversion").map(record => record.value))
      .toEqual([expect.objectContaining({ undoOperationId: undoId, revertedOperationId: build.operationId, status: "reverted" })]);
    const transitions = records.filter(record => record.kind === "transition");
    expect(transitions.map(record => [record.value.sequence, record.value.command.operationId]))
      .toEqual([...tickCommands.slice(0, 5).map(command => command.operationId), `${campaignId}.pause`, build.operationId, undoId]
        .map((id, index) => [index + 1, id]));
    sameBytes(JSON.stringify(records), JSON.stringify(client.recoveryCheckpoint.evidence.records), "Build Undo ordered evidence");
    sameBytes(fsrsBytes(final.state), fsrsBytes(opening), "Build Undo FSRS");
    sameBytes((await save(final.state, 8)).text, (await save(target.state, 8)).text, "Build Undo format-3");
  } finally {
    release.resolve();
    drain?.stop();
    await firstCommit;
    client?.dispose();
    appends?.spy.mockRestore();
    vi.useRealTimers();
  }
});

it("does no additional history serialization or journal encoding per sealed row", () => {
  for (const [index, { counts }] of run.ticks.entries()) {
    expect(counts.row, `observed row serialization at tick ${index + 1}`).toBeGreaterThan(0);
    expect(counts.row + counts.history, `history JSON calls at tick ${index + 1}: ${JSON.stringify(counts)}`).toBeLessThanOrEqual(jsonCallsPerRow);
    expect(counts.encode, `worker encoding calls at tick ${index + 1}`).toBeLessThanOrEqual(encodeCallsPerRow);
  }
});

// A local recursive function cannot be spied on at its internal call sites.
// The minimal seam is an imported, pure history patch-list materializer called
// once for each candidate built. The test can pull the spy's calls after each
// tick while the production function has no observer, counters or callbacks.
it.skip("builds at most one history patch list per tick (requires an imported candidate materializer seam)");
