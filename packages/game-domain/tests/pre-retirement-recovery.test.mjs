import { beforeAll, expect, it, vi } from "vitest";
import { createGameEvidenceCheckpoint } from "@gamify-surgery/game-domain";
import { decodeJournalValue, isEncodedJournalValue } from "../../../apps/player/src/session/journalEncoding";
import { journalRowText, LocalJournalDrain, MemoryJournalStorage } from "../../../apps/player/src/session/localJournal";
import { CloudCacheError } from "../../../apps/player/src/session/cloud/codecCache";
import { prepareJournalInWorker } from "../../../apps/player/src/session/cloud/journalCodec";
import { OperationalEngineClient } from "../../../apps/player/src/session/cloud/operationalEngineClient";
import { dispatchOperationalEngineRequest } from "../../../apps/player/src/session/cloud/operationalEngineDispatch";
import { OperationalEngineProcessor } from "../../../apps/player/src/session/cloud/operationalEngineProcessor";
import { encodeCloudSnapshot, loadCloudSnapshot } from "../../../apps/player/src/session/cloud/snapshotCodec";
import { createWorkerReceiptReceiver } from "../../../apps/player/src/session/cloud/workerDelivery";
import { LossyWorkerPort } from "../../../apps/player/src/session/cloud/workerDeliveryLossTestSupport";
import { evidenceClinic, fingerprintsFor, fsrsBytes, sha256, sharedFingerprints, tickCommands } from "./pre-retirement-evidence.fixture";

const key = "public.retirement.journal";
const owner = "public.retirement.writer";
const pause = { type: "SET_PAUSED", paused: true, operationId: "public.retirement.pause" };
const build = { type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId: "public.retirement.undo-hall",
  x: 39, y: 27, orientation: 0, operationId: "public.retirement.build" };
const undoId = "public.retirement.undo";
const SEALED_ENVELOPES_SHA256 = "518e295f9ca2d79229fc3706227126f44a67f6b4eb09683b7ba2e7e3de491f97";

async function simulate(lostReply) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  let client;
  let drain;
  try {
    const opening = evidenceClinic();
    const checkpoint = createGameEvidenceCheckpoint(opening);
    const campaign = { campaignId: opening.campaignId, name: "Public retirement clinic", status: "resumable",
      createdAtRealMs: 0, updatedAtRealMs: 0,
      tutorial: { guidance: null, introDismissed: true, dailyRoutinePause: null, dailyRoutineTipAcknowledgments: [] } };
    const lineage = { branchId: key, sequence: 0, parents: [] };
    const seed = { checkpoint, campaign, source: null, confirmed: null, usageQuestions: [], snapshotPolicy: { lineage } };
    const store = new MemoryJournalStorage();
    const head = await store.bind(key, owner, null, seed, sha256(JSON.stringify(seed)));
    const attempts = [];
    const append = store.append.bind(store);
    vi.spyOn(store, "append").mockImplementation(async (address, writer, from, rows, encoded) => {
      attempts.push({ from, through: rows.at(-1).version, rows: JSON.stringify(rows), encoded: JSON.stringify(encoded) });
      const through = await append(address, writer, from, rows, encoded);
      if (lostReply && attempts.length === 1) throw new CloudCacheError("timeout");
      return through;
    });

    // Only the transport and durable store are in-process. Commands, batching,
    // hashing, compression, retry fencing and recovery use the player path.
    const processor = new OperationalEngineProcessor();
    const port = new LossyWorkerPort(post => createWorkerReceiptReceiver(post, request => {
      queueMicrotask(() => dispatchOperationalEngineRequest(processor, request, post));
    }));
    const ready = OperationalEngineClient.create({ checkpoint, visibleState: opening, atRealMs: 0,
      useBundledContext: true, snapshotOnly: true }, () => port);
    port.announceReady();
    client = await ready;
    const errors = [];
    drain = new LocalJournalDrain(store, key, owner, head.highWater, error => errors.push(error), rows => client.hashJournalRows(rows));
    const admit = (result, clock = false) => {
      expect(result.replayed).toBe(false);
      expect(result.delta).toBeTruthy();
      drain.acceptAdmitted({ delta: result.delta, campaign, usageQuestions: [], writerGeneration: owner }, clock, clock);
    };

    async function recover() {
      const data = await store.read(key);
      const restored = await prepareJournalInWorker({ data, local: true, encode: false });
      const live = await encodeCloudSnapshot({ state: client.state, campaign,
        lineage: { ...lineage, sequence: client.recoveryCheckpoint.snapshot.head.sequence } });
      const saved = await encodeCloudSnapshot({ state: restored.state, campaign,
        lineage: { ...lineage, sequence: restored.seed.checkpoint.snapshot.head.sequence } });
      expect(saved.snapshot.uncompressedSha256).toBe(live.snapshot.uncompressedSha256);
      const loaded = await loadCloudSnapshot({ snapshot: saved.snapshot, lineage: saved.lineage, revision: "1",
        expectedRevision: "1", expectedCampaignId: campaign.campaignId });
      expect(fsrsBytes(restored.state) === fsrsBytes(opening)).toBe(true);
      // The format-3 envelope canonicalizes object keys. Compare its loaded
      // learning state to the canonical save body and preserve array order.
      expect([loaded.state.learningHistories, loaded.state.reviewIntents])
        .toEqual([restored.state.learningHistories, restored.state.reviewIntents]);
      expect(restored.seed.checkpoint.evidence.records).toEqual(client.recoveryCheckpoint.evidence.records);
      for (const row of data.rows) expect(row.sha256).toBe(sha256(journalRowText(row)));
      return { rows: data.rows, checkpoint: restored.seed.checkpoint, state: restored.state,
        format3: saved.snapshot.uncompressedSha256, format3BodyBytes: saved.sizes.decodedGameBytes };
    }

    for (const command of tickCommands(opening)) admit(await client.execute(command), true);
    expect(await drain.drain()).toBe(!lostReply);
    expect(drain.committed).toBe(head.highWater + (lostReply ? 0 : 1));
    const prefix = await recover();
    expect(prefix.rows).toHaveLength(1);
    expect(prefix.rows[0].delta.head.sequence - prefix.rows[0].delta.fromSequence).toBe(2);
    const [packedPrefix] = JSON.parse(attempts[0].encoded);
    expect(packedPrefix.journalEncoding).toBe("gzip-json-v1");
    expect(JSON.stringify(await decodeJournalValue(packedPrefix))).toBe(JSON.stringify(prefix.rows[0]));

    const target = await client.execute(pause);
    admit(target);
    const built = await client.execute(build);
    admit(built);
    expect(built.state.operationReceipts[build.operationId]?.status).toBe("applied");
    expect(built.state.rooms.some(room => room.id === build.roomId)).toBe(true);
    const undone = await client.undo(target.state, undoId);
    admit(undone);
    expect(undone.state).toEqual(target.state);
    expect(undone.delta.records.filter(record => record.kind === "build-reversion").map(record => record.value))
      .toEqual([expect.objectContaining({ undoOperationId: undoId, revertedOperationId: build.operationId, status: "reverted" })]);

    expect(await drain.drain()).toBe(true);
    expect(errors.map(error => error.reason)).toEqual(lostReply ? ["timeout"] : []);
    expect(attempts.map(({ from, through }) => [from, through])).toEqual(lostReply ? [[0, 1], [0, 1], [1, 4]] : [[0, 1], [1, 4]]);
    if (lostReply) expect(attempts[1]).toEqual(attempts[0]);
    const final = await recover();
    expect(final.rows).toHaveLength(4);
    const encoded = [attempts[0].encoded, attempts.at(-1).encoded];
    const decoded = await Promise.all(encoded.flatMap(text => JSON.parse(text)).map(decodeJournalValue));
    expect(JSON.stringify(decoded) === JSON.stringify(final.rows)).toBe(true);
    expect(JSON.stringify(final.rows[0])).toBe(JSON.stringify(prefix.rows[0]));
    expect(final.checkpoint.evidence.records.slice(0, prefix.checkpoint.evidence.records.length))
      .toEqual(prefix.checkpoint.evidence.records);
    expect(final.state).toEqual(target.state);
    return { openingHash: sha256(JSON.stringify(opening)), prefix, final, encoded };
  } finally {
    drain?.stop();
    client?.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
}

let control;
beforeAll(async () => { control = await simulate(false); });

it("matches the frozen sealed rows, storage checksums, recovery and format-3 bytes", () => {
  const { openingHash, prefix, final, encoded } = control;
  // The decoder authenticates the payload against its uncompressed identity.
  // Pin that identity and the storage metadata in their original batches.
  const envelopes = encoded.map(text => JSON.parse(text).map(value => {
    if (!isEncodedJournalValue(value)) return value;
    const { compressedBytes: _compressedBytes, dataBase64: _dataBase64, ...payload } = value.payload;
    return { ...value, payload };
  }));
  const { encoded: _compressedPin, ...journalPins } = sharedFingerprints.journal;
  expect({
    rows: sha256(JSON.stringify(final.rows)),
    rowChecksums: sha256(JSON.stringify(final.rows.map(row => row.sha256))),
    sealedEnvelopes: sha256(JSON.stringify([envelopes, final.rows])),
    checkpoint: sha256(JSON.stringify([prefix.checkpoint, final.checkpoint])),
    recoveryState: sha256(JSON.stringify([prefix.state, final.state])),
    format3: sha256(JSON.stringify([prefix.format3, final.format3])),
    format3BodyBytes: [prefix.format3BodyBytes, final.format3BodyBytes],
  }).toEqual({ ...journalPins, ...fingerprintsFor(openingHash).recovery, sealedEnvelopes: SEALED_ENVELOPES_SHA256 });
});

it("retries the same sealed prefix after a lost commit reply and recovers the same Build Undo", async () => {
  const retried = await simulate(true);
  for (const key of ["openingHash", "prefix", "final", "encoded"]) {
    expect(JSON.stringify(retried[key]) === JSON.stringify(control[key]), key).toBe(true);
  }
});
