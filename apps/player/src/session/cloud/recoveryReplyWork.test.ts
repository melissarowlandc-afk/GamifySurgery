import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { WorkerOptions } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import {
  deserializeGameState, importGameEvidence, PROTOTYPE_DOMAIN_CONTEXT,
  type GameCommand, type GameEvidenceCheckpoint, type GameState,
} from "@gamify-surgery/game-domain";
import * as patchMaterializer from "../../../../../node_modules/@gamify-surgery/game-domain/src/game-evidence-json";
import { journalRowText, LocalJournalDrain, MemoryJournalStorage, type JournalRow } from "../localJournal";
import { CloudCacheError } from "./codecCache";
import { decompressCloudText } from "./codecCompression";
import { logicalJsonText, type CodecJson } from "./codecJson";
import { codecTestCampaign } from "./codecTestSupport";
import { CloudCodecWorker } from "./codecWorker";
import { bindJournal, prepareJournal } from "./journalCodec";
import { OperationalEngineClient, type OperationalEnginePort } from "./operationalEngineClient";
import { nativeOperationalEngineTestPort } from "./operationalEngineNativeTestSupport";
import type { OperationalEngineReply, OperationalEngineResult } from "./operationalEngineProtocol";
import { loadCloudSnapshot, snapshotCopy } from "./snapshotCodec";

const nativeProbe = vi.hoisted(() => ({ next: undefined as { buffer: SharedArrayBuffer; epoch: number } | undefined }));
vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const preload = new URL("./recoveryReplyWork.native.testSupport.mjs", import.meta.url);
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        const probe = nativeProbe.next;
        super(filename, probe ? { ...options, workerData: probe, execArgv: ["--import", preload.href] } : options);
      }
    },
  };
});

const epoch = 1_800_000_000_000;
const speed = 4;
const pulseMs = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.clock.realMillisecondsPerFacilityMinuteAt1x / speed;
const observedTicks = 60;
const warmTicks = 12;
const owner = "public.recovery-reply.writer";
const successor = "public.recovery-reply.successor";
const lineage = { branchId: "public.recovery-reply", sequence: 0, parents: [] };
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const fingerprint = (value: unknown) => sha(JSON.stringify(value));
const stateFingerprint = (state: GameState) => sha(logicalJsonText(JSON.parse(JSON.stringify(state)) as CodecJson));
const jsonBytes = (value: unknown) => value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value), "utf8");

function replyBytes(reply: OperationalEngineReply) {
  // Timing values are telemetry. Hold their JSON widths fixed without changing
  // the received message. Count all other fields, including future non-view fields.
  const stable = <T extends object>(value: T) => ({ ...value,
    ...(Object.hasOwn(value, "computeMs") ? { computeMs: 0 } : {}),
    ...(Object.hasOwn(value, "diffMs") ? { diffMs: 0 } : {}),
  });
  const { projection, ...nonView } = stable(reply as Record<string, unknown>);
  const view = projection as Record<string, unknown> | undefined;
  return {
    state: jsonBytes(nonView.patch), recovery: jsonBytes(nonView.snapshotPatch), journal: jsonBytes(nonView.delta),
    viewPatch: jsonBytes(view?.patch), nonView: jsonBytes(nonView),
    whole: jsonBytes({ ...nonView, ...(view ? { projection: stable(view) } : {}) }),
  };
}
type ReplyBytes = ReturnType<typeof replyBytes>;

function prefixHashes(state: GameState, checkpoint: GameEvidenceCheckpoint) {
  return {
    state: stateFingerprint(state),
    evidence: fingerprint([checkpoint.snapshot.head, checkpoint.evidence.records]),
    fsrs: fingerprint([state.learningHistories, state.reviewIntents]),
  };
}

function sealedRows(rows: readonly JournalRow[]): string {
  const valid = rows.filter(row => row.sha256 === sha(journalRowText(row))).length;
  expect(valid, "Rows with verified uncompressed SHA-256").toBe(rows.length);
  return fingerprint(rows);
}

type Control = {
  workerDiffs: number;
  bytes: ReplyBytes;
  checkpoint: ReturnType<typeof prefixHashes>;
  undo: string;
  published: ReturnType<typeof prefixHashes>;
  sealed: string;
  format3: string;
};

// Select exact controls by the warmed opening of the measured interval, as in
// the frozen scheduled-arrival-capacity and bounded-history-journal suites.
const baselineWork = {
  workerDiffs: 60,
  bytes: { state: 1190767, recovery: 1346528, journal: 2178861, viewPatch: 1509566, nonView: 4726836, whole: 6241742 },
};
const fsrs = "2d726eed10c16f13dee0825c1da102a0a67679522b809dcc5efe77f15baffb7c";
const checkpointEvidence = "0807d3eda3e9ed824ee94e13ec3e3ad8dfd1bc4740844d3d2827a36320e56895";
const publishedEvidence = "fb2e693719a79df0d04d3757abd1872fdfba668bde204a31b36c47435e1e1abc";
const basePins: Record<string, Control> = {
  // Plain release 62 (7bf32f58).
  "97ba031e454e971439edcfa4df16d102c143fe7f10fda13b2a38e5abcea34a25": {
    ...baselineWork,
    checkpoint: { state: "8758f16802326513ba55ccb9b2ec1fcb7e979640233e06779815bd3e2846353b", evidence: checkpointEvidence, fsrs },
    undo: "134ca662cafacd4e743daeccd3cfbb699267400276a8d6fa979f6694745602f9",
    published: { state: "7ce0e1247a3b8b0a56dfa41e1e8be4e896322c9ab32188cb45fe4a7818f4efe9", evidence: publishedEvidence, fsrs },
    sealed: "2228ce2f1a8af2f74dc660f0fc905ef2da51ca57503fd5e3e27b99410e55ce11",
    format3: "126e1c96992bed5dfa0890a3e910742bd65f82b6900f0a9dcef8dd2214a80320",
  },
  // Release 62 with M1/M2 restored.
  "af264ea62ae35342566e3c73b0dc692e6449d448aff29390a1586462f22fba11": {
    ...baselineWork,
    checkpoint: { state: "1e42ede1e69be98c01dda5bbeadd95a73e04ac8e67f46958404281a074fa2e80", evidence: checkpointEvidence, fsrs },
    undo: "e443b4daf19122e75fe3b77c05b7de7dc80bd0a2239a57d831fa4f65d7ff98a7",
    published: { state: "07191233dfe2e06527f1e2cf53b41e33b181fdfa57a58376220d1e9935500354", evidence: publishedEvidence, fsrs },
    sealed: "637ed183f060dcfceae76024c8e2f11bdeeffe054c908b665517cfa0e8cd5ff4",
    format3: "5ef8ff6e61a84bf04066381a78de5ddc71fd25861298bfa68379f5adb9603ac5",
  },
  // M6 manual-raise integration-running checkpoint, with the existing work budget.
  "5e36fa3fa3e9aa5bb3285387dce0021cb999c0dd0fef5c8df42d6de8723d0e7b": {
    ...baselineWork,
    checkpoint: {
      state: "5ccfc9ad45d893d910740a2ca44839fcbcba76c4f2745147c284f8ae4ea44c78",
      evidence: "db9020b7468e2d0891756b70c816b1c8f736f0394eddf8e8ed3639114d59dac3",
      fsrs: "67ea79cda32b3158e176694a46dbe0ce11bae21127865acaa675f63f771402d5",
    },
    undo: "89d0f1c0a44856891de727b1643e7dbb60cb193de2e892682b4457170519330e",
    published: {
      state: "4e63fa889615f63ecc0d6ee005ef8db08851b8d784d771298bf359b0ebeb01ef",
      evidence: "2ac3f1f94b1fb0297067056b63c5d955e84070c670a27ce2b9bfb3e89f57dd84",
      fsrs: "67ea79cda32b3158e176694a46dbe0ce11bae21127865acaa675f63f771402d5",
    },
    sealed: "bad550f638203e820493ede194a35ec56f0a0f38362eb7ed831b28f324c473dc",
    format3: "aea0717ccda5a6f6d6d5e1238244ef0a94cb188929a8001ba9b4c87af7f9ed46",
  },
};

async function runClinic() {
  const fixture = new URL("../../../../../tests/fixtures/level-five-integration-checkpoints-20261012.json", import.meta.url);
  const source = JSON.stringify(JSON.parse(readFileSync(fixture, "utf8"))["integration-running"]);
  const campaign = codecTestCampaign(source);
  const key = campaign.campaignId;
  const confirmed = await snapshotCopy(deserializeGameState(source), campaign, "1", epoch, lineage);
  const opening = await loadCloudSnapshot({ snapshot: confirmed.snapshot, revision: "1", expectedRevision: "1", expectedCampaignId: key, lineage });
  expect(opening.state.facilityLevel).toBe(5);
  expect(Object.values(opening.state.learningHistories).filter(history => history.reviews.length > 0).length).toBeGreaterThan(0);

  // Shared slots are probe attached, root diffs, and the deterministic clock offset.
  const metrics = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const bytes: ReplyBytes = { state: 0, recovery: 0, journal: 0, viewPatch: 0, nonView: 0, whole: 0 };
  let observing = false, commands = 0, appliedReplies = 0;
  let discardNextReply = false, discardedSequence: number | undefined;

  function createPort(): OperationalEnginePort {
    nativeProbe.next = { buffer: metrics.buffer as SharedArrayBuffer, epoch };
    let native: OperationalEnginePort;
    try { native = nativeOperationalEngineTestPort(); } finally { nativeProbe.next = undefined; }
    const port: OperationalEnginePort = {
      onmessage: null, onerror: null, onmessageerror: null, terminate: () => native.terminate(),
      postMessage(request) {
        if (observing && request.kind === "command" && request.command.type === "ADVANCE_TICK") commands++;
        native.postMessage(request);
      },
    };
    native.onmessage = event => {
      const reply = event.data;
      if ("kind" in reply) {
        if (discardNextReply && reply.kind === "applied") {
          discardNextReply = false;
          discardedSequence = reply.replayed ? undefined : reply.head.sequence;
          // The native worker already posted its accepted result. Lose it and
          // report worker loss before the client can publish any of its data.
          port.onerror?.({ preventDefault() {} } as ErrorEvent);
          return;
        }
        if (observing) {
          if (reply.kind === "applied") appliedReplies++;
          const size = replyBytes(reply);
          for (const part of Object.keys(bytes) as (keyof ReplyBytes)[]) bytes[part] += size[part];
        }
      }
      port.onmessage?.(event);
    };
    native.onerror = event => port.onerror?.(event);
    native.onmessageerror = event => port.onmessageerror?.(event);
    return port;
  }

  const store = new MemoryJournalStorage();
  const codec = new CloudCodecWorker(null);
  const journalFields = { campaign, usageQuestions: [], writerGeneration: owner };
  const bind = await bindJournal(store, key, owner, {
    ...journalFields, checkpoint: opening.checkpoint, confirmed, source: null, snapshotPolicy: { lineage },
  }, codec);

  const append = store.append.bind(store);
  const retryBytes: string[] = [];
  let loseAck = false, watchRetry = false;
  const attempts = vi.spyOn(store, "append").mockImplementation(async (...args) => {
    if (watchRetry) retryBytes.push(JSON.stringify(args));
    const through = await append(...args);
    if (loseAck) { loseAck = false; throw new CloudCacheError("timeout"); }
    return through;
  });

  const openClient = (checkpoint: GameEvidenceCheckpoint, visibleState: GameState) => OperationalEngineClient.create({
    checkpoint, visibleState, atRealMs: Date.now(), snapshotOnly: true,
    projection: { revision: 0, args: [visibleState.openChartEncounterId, false, null], followOpenChart: true },
  }, createPort);
  let client!: OperationalEngineClient;
  const drain = new LocalJournalDrain(store, key, owner, bind.highWater, () => {}, rows => client.hashJournalRows(rows));
  let stale: LocalJournalDrain | undefined;
  const admit = (result: OperationalEngineResult, ordinary = false, writer = drain) => {
    expect(result.replayed, "Accepted command replayed").toBe(false);
    if (!result.delta) throw new Error("Accepted command had no journal transition");
    writer.acceptAdmitted({ ...journalFields, delta: result.delta }, ordinary, ordinary);
  };
  const send = async (command: GameCommand, ordinary = false) => {
    const result = await client.execute(command);
    expect(result.state.operationReceipts[command.operationId]?.status, "Command receipt status").toBe("applied");
    admit(result, ordinary);
    return result;
  };
  const tick = (operationId: string): GameCommand => {
    const advancedAtRealMs = epoch + Atomics.add(metrics, 2, pulseMs) + pulseMs;
    // Advance admitted clock pulses independently of storage. Drain only at
    // the named barriers to construct a deterministic uncommitted interval.
    vi.setSystemTime(advancedAtRealMs);
    return { type: "ADVANCE_TICK", operationId, advancedAtRealMs };
  };
  const recover = async (encode = false) => {
    const recovered = await prepareJournal(store, key, codec, { local: true, encode });
    if (!recovered?.state || !recovered.seed) throw new Error("Journal did not restore a clinic");
    return { state: recovered.state, seed: recovered.seed, candidate: recovered.candidate };
  };
  const readRows = async () => (await store.read(key))!.rows;

  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(epoch);
  try {
    client = await openClient(opening.checkpoint, opening.state);
    expect(Atomics.load(metrics, 0), "Native materializer probe attached").toBe(1);
    await send({ type: "SET_SIMULATION_SPEED", speed, operationId: "recovery-reply.4x" });
    let current = await send({ type: "SET_PAUSED", paused: false, operationId: "recovery-reply.play" });
    for (let i = 0; i < warmTicks; i++) current = await send(tick(`recovery-reply.warm.${i}`), true);
    expect(await drain.drain(), "Warm prefix durable").toBe(true);
    const openingTick = client.state.facilityTick, openingSequence = current.head.sequence;
    const openingHash = stateFingerprint(client.state);
    expect(client.state.simulationSpeed).toBe(speed);
    const priorWorkerDiffs = Atomics.load(metrics, 1);
    let mainDiffs = 0;
    const diff = patchMaterializer.evidencePatches;
    const mainProbe = vi.spyOn(patchMaterializer, "evidencePatches").mockImplementation((base, next, path) => {
      if (!path?.length) mainDiffs++;
      return diff(base, next, path);
    });
    observing = true;
    try {
      for (let i = 0; i < observedTicks; i++) current = await send(tick(`recovery-reply.tick.${i}`), true);
    } finally { observing = false; mainProbe.mockRestore(); }
    const workerDiffs = Atomics.load(metrics, 1) - priorWorkerDiffs;
    const counts = { commands, appliedReplies, ticks: client.state.facilityTick - openingTick, transitions: current.head.sequence - openingSequence };

    const cp = await client.checkpoint();
    const checkpoint = prefixHashes(importGameEvidence(cp.snapshot, cp.evidence), cp);
    expect(checkpoint.state, "Explicit checkpoint covers the published state").toBe(stateFingerprint(client.state));
    expect(await drain.drain(), "Measured prefix durable").toBe(true);
    const atCheckpoint = await recover();
    expect(prefixHashes(atCheckpoint.state, atCheckpoint.seed.checkpoint)).toEqual(checkpoint);

    const target = (await send({ type: "SET_PAUSED", paused: true, operationId: "recovery-reply.pause" })).state;
    const roomId = "public.recovery-reply.hallway";
    const built = await send({ type: "PLACE_ROOM", roomDefinitionId: "room.hallway", roomId, x: 71, y: 0,
      operationId: "recovery-reply.build" });
    expect(built.state.rooms.some(room => room.id === roomId), "Build changed the layout").toBe(true);
    const undone = await client.undo(target, "recovery-reply.undo");
    admit(undone);
    expect(fingerprint(undone.state), "Build Undo restores the exact target state").toBe(fingerprint(target));
    expect(undone.delta!.records.filter(record => record.kind === "build-reversion").length).toBe(1);
    const undo = fingerprint([undone.state, undone.delta]);
    await send({ type: "SET_PAUSED", paused: false, operationId: "recovery-reply.resume" });
    await send(tick("recovery-reply.pending.1"), true);
    const last = await send(tick("recovery-reply.pending.2"), true);
    const durableBeforeLoss = (await store.head(key))!.highWater;
    expect(durableBeforeLoss, "A published interval is pending at worker loss").toBeLessThan(drain.highWater);

    discardNextReply = true;
    const lost = tick("recovery-reply.lost");
    await expect(client.execute(lost)).rejects.toMatchObject({ code: "engine-worker" });
    expect(discardedSequence, "The worker applied exactly one unpublished transition").toBe(last.head.sequence + 1);
    expect(fingerprint(client.state), "The lost reply never published").toBe(fingerprint(last.state));
    expect((await store.head(key))!.highWater, "Worker loss never acknowledges journal work").toBe(durableBeforeLoss);
    const recovery = client.recoveryCheckpoint;
    const published = prefixHashes(importGameEvidence(recovery.snapshot, recovery.evidence), recovery);
    expect(recovery.snapshot.head.sequence, "Recovered head includes the uncommitted interval").toBe(last.head.sequence);
    expect(published.state, "Recovered worker seed includes the last published state").toBe(stateFingerprint(last.state));
    client = await openClient(recovery, last.state);

    watchRetry = true; loseAck = true;
    expect(await drain.drain(), "A committed append with a lost ACK reports failure").toBe(false);
    expect(drain.error).toMatchObject({ reason: "timeout" });
    expect(drain.committed, "The client is still waiting for the ACK").toBe(durableBeforeLoss);
    expect((await store.head(key))!.highWater, "The first append did commit").toBe(drain.highWater);
    const beforeRetry = sealedRows(await readRows());
    await vi.advanceTimersByTimeAsync(250);
    expect(await drain.drain(), "The captured append retries successfully").toBe(true);
    watchRetry = false;
    expect(retryBytes.length, "Append attempts across the lost ACK").toBe(2);
    expect(retryBytes[0] === retryBytes[1], "Exact same-process append request bytes across retry").toBe(true);
    const rows = await readRows(), sealed = sealedRows(rows);
    expect(sealed, "The durable sealed rows are unchanged across retry").toBe(beforeRetry);
    expect(rows.at(-1)!.delta?.head.sequence).toBe(last.head.sequence);

    const recovered = await recover(true);
    expect(prefixHashes(recovered.state, recovered.seed.checkpoint), "Journal and worker recover the same prefix").toEqual(published);
    if (recovered.candidate?.saveFormat !== 3) throw new Error("Journal did not produce a format-3 candidate");
    const format3 = sha(await decompressCloudText(recovered.candidate.snapshot));

    const rotated = await bindJournal(store, key, successor, { ...recovered.seed, writerGeneration: successor }, codec);
    // Give the old writer the *current* high-water so the owner check itself
    // must reject the write even when the proposed row starts at the right version.
    stale = new LocalJournalDrain(store, key, owner, rotated.highWater, () => {}, values => client.hashJournalRows(values));
    admit(await client.execute({ type: "SET_PAUSED", paused: true, operationId: "recovery-reply.stale" }), false, stale);
    const beforeStale = attempts.mock.calls.length;
    expect(await stale.drain(), "The previous writer is fenced").toBe(false);
    expect(stale.error).toMatchObject({ reason: "conflict" });
    expect(stale.canAccept, "The fenced writer cannot admit more work").toBe(false);
    await vi.advanceTimersByTimeAsync(12_000);
    const staleAttempts = attempts.mock.calls.length - beforeStale;
    expect(staleAttempts, "No automatic retry after a writer conflict").toBe(1);
    expect((await store.head(key))!.highWater).toBe(rotated.highWater);
    expect((await store.head(key))!.owner === successor, "The successor kept the writer lease").toBe(true);
    const afterStale = await recover(true);
    expect(prefixHashes(afterStale.state, afterStale.seed.checkpoint), "The fenced attempt leaves recovery unchanged").toEqual(published);
    expect(sha(await decompressCloudText(afterStale.candidate!.snapshot)), "The fenced attempt leaves the recovered save unchanged").toBe(format3);

    return { openingHash, counts, bytes, workerDiffs, mainDiffs, checkpoint, undo, published, sealed, format3 };
  } finally {
    stale?.stop(); drain.stop(); client?.dispose(); codec.dispose(); attempts.mockRestore(); vi.useRealTimers();
  }
}

// One shared prefix. Run the native work within the CI test timeout, with no
// beforeAll dependency on the faster host's hook timeout.
let run: ReturnType<typeof runClinic> | undefined;
const clinic = () => run ??= runClinic();
function control(openingHash: string): Control {
  const pins = basePins[openingHash];
  if (!pins) throw new Error(`Unrecognized warmed opening SHA-256 ${openingHash}`);
  return pins;
}

it("accepts exactly 60 measured 4x commands, native replies and transitions", async () => {
  const observed = await clinic();
  expect(observed.counts).toEqual({ commands: 60, appliedReplies: 60, ticks: 60, transitions: 60 });
});

it("materializes zero cumulative evidence patches on the 60 ordinary ticks", async () => {
  const { openingHash, workerDiffs, mainDiffs } = await clinic();
  expect(workerDiffs + mainDiffs,
    `Full recovery diffs (recorded worker base ${control(openingHash).workerDiffs}, observed worker ${workerDiffs}, client ${mainDiffs})`).toBe(0);
});

it("reduces total non-view UTF-8 reply bytes across the same 60 native replies", async () => {
  const { openingHash, bytes } = await clinic();
  const base = control(openingHash).bytes;
  expect(bytes.nonView, `Non-view UTF-8 byte budget. Observed ${JSON.stringify(bytes)}. Base ${JSON.stringify(base)}.`).toBeLessThan(base.nonView);
});

it("preserves the exact checkpoint, Build Undo, sealed journal and fault-recovery fingerprints", async () => {
  const { openingHash, checkpoint, undo, published, sealed, format3 } = await clinic();
  const expected = control(openingHash);
  expect({ checkpoint, undo, published, sealed, format3 }).toEqual({
    checkpoint: expected.checkpoint, undo: expected.undo, published: expected.published, sealed: expected.sealed, format3: expected.format3,
  });
});
