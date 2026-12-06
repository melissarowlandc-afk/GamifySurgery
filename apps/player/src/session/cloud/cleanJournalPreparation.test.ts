import { afterEach, expect, it, vi } from "vitest";
import type { GameState } from "@gamify-surgery/game-domain";
import { startFacilityClock } from "../facilityClock";
import { LocalJournalDrain } from "../localJournal";
import { decompressCloudText } from "./codecCompression";
import {
  context, epoch, learningHashes, levelFiveCopy, portableRequestHash, preparationHarness, requestOf,
  sealedHash, sha, since, smallCopy, stateHash, tickMs, type PreparationHarness,
} from "./cleanJournalPreparation.testSupport";
import { bindJournal, prepareJournal } from "./journalCodec";
import { encodeCloudSnapshot } from "./snapshotCodec";
import { deferred } from "./syncTestSupport";
import { scheduler } from "./tickAdmissionCadenceTestSupport";
import { CloudSyncError, type CloudFrozenOperation } from "./transport";

type Mounted = Awaited<ReturnType<PreparationHarness["open"]>>;
// The compatible paused opening selects the uncompressed control for each base.
// Only the fingerprints are retained. No portable assertion uses gzip bytes.
const controls: Record<string, {
  committed: string;
  retryRequest: string;
  sealedDrain?: string;
  learning?: ReturnType<typeof learningHashes>;
}> = {
  // Plain release 63 (93242f1e).
  d6472b192957601e10e21796c5da267af68eb9693fb2bcde574a0e10e727ef70: {
    committed: "64dcdbc8daefbbd1e08cabb8c34a01ed7ea1207777864f2229165899add606a1",
    retryRequest: "91d1b378463d4fc5bb5fc42b14e8496660d63ab2c055278751f9cc9a334c0cfe",
  },
  // Release 63 with M1/M2 restored.
  "24a3985e5e0758a0a218d0899c4d2f4fe4e221ee883e116ba359bdfbde7e1269": {
    committed: "b68cfda318afd4ae6c7868446fca25313691b8166476c770ebb1e62ceecae6f1",
    retryRequest: "4ee40ddfdf3edaa3d158215aef81d7fa6328c3edba713bebdc6a599ea6733cb4",
  },
  // Accepted M6 manual-pay integration-running checkpoint.
  "49218c5153ea6f1bb8b609f2dc9b3b4d589373119cd055d382b73c5b50577fae": {
    committed: "f424aa34d2f3b6e1eb03f47936b4f5ed9e2b903952d372b4adff6910fb9ea3c1",
    retryRequest: "713ea7e6f3edd67b857cbe183b544e4b420ebd200507a136217ba97190f9a129",
    sealedDrain: "f6680e680ea847efa8b879e9d607722c565db92a31da0519c9bd6cdd115474a1",
    learning: {
      cards: "0984bf49e69f107f6ed4c89c4388557f49582dbfa0dde08da81937b9286764c7",
      reviews: "67ea79cda32b3158e176694a46dbe0ce11bae21127865acaa675f63f771402d5",
      due: "985d7fe0298706aeb6a9f09c581fca00fd5579510313152810edbd8d4f04451e",
    },
  },
};
const sealedDrainControl = "337ada37a1dfdea8a32e07e75f8adfbcd2320104a494fd19663b282e83af350f";
const learningControl = {
  cards: "afca3b441f7296d60d5d7aa3c0ea8a39a1b48e71e9fb39e8068d18054054b1e8",
  reviews: "2d726eed10c16f13dee0825c1da102a0a67679522b809dcc5efe77f15baffb7c",
  due: "22c93e0b0c3f6a1cc257b944559534490cf5054b37655fb266d59ce4a374ab90",
};

async function levelFive() {
  const copy = await levelFiveCopy();
  const h = preparationHarness(copy);
  try {
    const mounted = await h.open();
    const state = mounted.session.state;
    const read = (await h.store.read(h.key))!;
    const text = await decompressCloudText(copy.snapshot);
    const opening = JSON.parse(text) as { gameState: GameState };
    expect(state.facilityLevel).toBe(5);
    expect(state.simulationSpeed).toBe(4);
    expect(state.paused).toBe(true);
    expect(stateHash(state), "Playable state equals the verified format-3 opening").toBe(stateHash(opening.gameState));
    expect(read.snapshot.seed.confirmed?.snapshot.uncompressedSha256, "Seed bound to the confirmed snapshot").toBe(sha(text));
    expect(read.head.snapshotFormat).toBe(3);
    expect(read.head.highWater).toBe(read.head.snapshotThrough);
    expect(read.rows.length + read.snapshot.seed.usageQuestions.length).toBe(0);
    expect(Boolean(mounted.coordinator.pendingCandidate)).toBe(false);
    expect((await h.store.prepared(h.key)) === null, "Clean bind has no prepared candidate").toBe(true);
    expect(Object.values(state.learningHistories).reduce((n, history) => n + history.reviews.length, 0)).toBeGreaterThan(0);
    const openingHash = sha(text);
    const openingControl = controls[openingHash];
    if (!openingControl) throw new Error(`Unrecognized public paused opening SHA-256 ${openingHash}`);
    const { sealedDrain = sealedDrainControl, learning = learningControl, ...control } = openingControl;
    return { h, copy, ...mounted, control, sealedDrain, learning };
  } catch (error) { h.close(); throw error; }
}

async function cleanWindow(h: PreparationHarness, { session, actions }: Mounted) {
  const start = h.counts(), tick = session.state.facilityTick;
  let clockIntents = 0;
  const stop = startFacilityClock(scheduler, tickMs,
    () => ({ tick: session.state.facilityTick, paused: session.state.paused, speed: 4, visible: true, allowed: session.canExecute }),
    () => {
      const operationId = `clean-preparation.unexpected-tick.${++clockIntents}`;
      actions.tick(() => session.advanceClock({ type: "ADVANCE_TICK", operationId, advancedAtRealMs: Date.now() }, context));
    });
  try {
    await h.advance(1_000);
    await session.pulse(); // The first visible heartbeat after binding.
    await h.idle();
    expect(await session.foreground(), "Visible foreground check").toBe(true);
    await h.idle();
    for (let second = 0; second < 300; second++) {
      await h.advance(1_000);
      await session.pulse();
      await h.idle();
    }
    expect(session.canExecute, "Paused clinic retains its checked lease").toBe(true);
    expect(session.state.paused).toBe(true);
    expect(session.state.facilityTick - tick).toBe(0);
    return { ...since(start, h), clockIntents };
  } finally { stop(); }
}

async function heartbeatsTo(h: PreparationHarness, session: Mounted["session"], end: number) {
  while (h.clock.mono < end) {
    const next = Math.min(end, (Math.floor(h.clock.mono / 15_000) + 1) * 15_000);
    await h.advance(next - h.clock.mono);
    await session.pulse();
    await h.idle();
  }
}

async function recover(h: PreparationHarness) {
  const restored = await prepareJournal(h.store, h.key, h.codec, { encode: false, local: true });
  if (!restored?.state || !restored.seed?.snapshotPolicy) throw new Error("Format-3 journal recovery failed");
  return { state: restored.state, seed: restored.seed, lineage: restored.seed.snapshotPolicy.lineage };
}

function sameAttempt(first: CloudFrozenOperation, next: CloudFrozenOperation) {
  return first.requestText === next.requestText && first.requestSha256 === next.requestSha256 &&
    first.createdAtMs === next.createdAtMs && first.operationId === next.operationId &&
    first.wireRequest?.text === next.wireRequest?.text && first.wireRequest?.sha256 === next.wireRequest?.sha256;
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("keeps the compatible paused bind free of full journal preparation while renewing its lease", async () => {
  const f = await levelFive();
  try {
    const { warmJobs: _jobs, ...work } = await cleanWindow(f.h, f);
    expect(f.h.renewAt, "Lease renewal schedule, milliseconds from bind").toEqual(Array.from({ length: 20 }, (_, i) => (i + 1) * 15_000));
    expect(work).toEqual({ ticks: 0, clockIntents: 0, appends: 0, fullPreparations: 0, snapshotEncodes: 0, preparedWrites: 0,
      rebaseRequests: 0, seedEncodes: 0, seedWrites: 0, engineCompactions: 0, commits: 0, renewals: 20 });
  } finally { f.h.close(); }
});

it("drains the exact pending tick and pause prefix after a clean interval and makes one eligible backup", async () => {
  const f = await levelFive();
  const { h, session, actions, command } = f;
  try {
    await cleanWindow(h, f);
    const start = h.counts(), openingTick = session.state.facilityTick;
    expect(Boolean(await command({ type: "SET_PAUSED", paused: false, operationId: "clean-preparation.play" }))).toBe(true);
    const tick = (index: number) => actions.tick(() => session.advanceClock({ type: "ADVANCE_TICK",
      operationId: `clean-preparation.dirty-tick.${index}`, advancedAtRealMs: Date.now() }, context));
    await h.advance(tickMs);
    tick(1);
    await actions.settled();
    await h.advance(tickMs);
    const pending = h.engine.holdNextTick();
    try {
      tick(2);
      expect(await Promise.race([pending.received.then(() => true), actions.settled().then(() => false)]), "Native tick reply reached the hold").toBe(true);
      const pause = command({ type: "SET_PAUSED", paused: true, operationId: "clean-preparation.pause" });
      expect(session.state.facilityTick - openingTick, "Second tick reply still pending when Pause is queued").toBe(1);
      const durability = session.durable();
      pending.release();
      expect(Boolean(await pause)).toBe(true);
      expect(await durability, "Captured prefix durable").toBe(true);
    } finally { pending.release(); }
    await h.idle();
    expect(session.state.paused).toBe(true);
    expect(session.state.facilityTick - openingTick).toBe(2);
    const drain = (await h.store.read(h.key))!;
    expect(drain.rows.length).toBeGreaterThan(0);
    expect(drain.head.highWater - drain.head.snapshotThrough).toBe(drain.rows.length);
    const sealedDrain = sealedHash(drain.rows);
    // Pause itself drains locally. Request the existing explicit pause checkpoint.
    expect(h.counts().commits - start.commits).toBe(0);
    expect(await session.checkpointNow("pause")).toBe(true);
    await h.idle();
    expect(await session.checkpointNow("pause"), "Repeated checkpoint with no progress").toBe(true);
    await h.idle();
    const dirty = since(start, h);
    expect(stateHash((await recover(h)).state), "Recovered captured prefix").toBe(stateHash(session.state));
    expect(h.engineFailures(), "Native engine failures during the captured drain").toBe(0);
    expect(dirty.ticks).toBe(2);
    expect(dirty.commits).toBe(1);
    expect(h.attempts.length).toBe(1);
    expect(sealedDrain, "Exact sealed rows and individual SHA-256s").toBe(f.sealedDrain);
  } finally { h.close(); }
});

it("does no additional full rebase when the adjacent backup acknowledges the compacted prefix", async () => {
  const f = await levelFive();
  const { h, session, coordinator, command } = f;
  try {
    await h.advance(1_000);
    const start = h.counts();
    expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed: 2, operationId: "clean-preparation.rebase-dirty" }))).toBe(true);
    expect(await session.durable()).toBe(true);
    await h.idle();
    await heartbeatsTo(h, session, 299_000);
    const prefix = (await h.store.head(h.key))!;
    expect(prefix.highWater).toBeGreaterThan(prefix.snapshotThrough);
    expect(since(start, h).rebaseRequests).toBe(0);
    expect(since(start, h).commits).toBe(0);
    await heartbeatsTo(h, session, 300_000);
    const local = since(start, h);
    const rebased = (await h.store.head(h.key))!;
    expect(rebased.snapshotThrough).toBe(prefix.highWater);
    expect(local.rebaseRequests).toBe(1);
    expect(local.seedWrites).toBe(1);
    expect(local.commits).toBe(0);
    const boundary = h.counts();
    const taskStart = h.tasks.length;

    // Lose the first transmission before acceptance. The real retry reconciles
    // the missing operation under the same live writer and resends frozen bytes.
    h.server.faults.push({ method: "commit", at: "before", error: new CloudSyncError("network") });
    await heartbeatsTo(h, session, 301_000);
    expect(h.attempts.length).toBe(1);
    expect(h.counts().commits).toBe(0);
    const first = h.attempts[0]!;
    const frozen = (await h.cache.read(h.scope, true))?.entry.recovery?.inFlight;
    expect(Boolean(frozen && sameAttempt(first, frozen)), "Original transmission matches the durable frozen request").toBe(true);
    expect(await coordinator.retry(true), "Same-writer retry succeeds").toBe(true);
    await h.idle();
    const ack = since(boundary, h);
    expect(h.attempts.length).toBe(2);
    const retry = h.attempts[1]!;
    expect(sameAttempt(first, retry), "Retry reuses every frozen request byte").toBe(true);
    expect(ack.commits).toBe(1);
    expect(coordinator.confirmedRevision).toBe("2");
    const last = (await h.store.head(h.key))!;
    expect(last.highWater).toBe(prefix.highWater);
    expect(last.snapshotThrough).toBe(prefix.highWater);
    expect(last.owner === prefix.owner, "Acknowledgement preserves the writer").toBe(true);

    const accepted = requestOf(retry);
    const committedText = await decompressCloudText(coordinator.confirmed!.snapshot);
    const committed = sha(committedText);
    expect(accepted.snapshot.uncompressedSha256).toBe(committed);
    const retryRequest = await portableRequestHash(accepted);
    const localSave = await recover(h);
    const encoded = await encodeCloudSnapshot({ state: localSave.state, campaign: localSave.seed.campaign,
      lineage: { ...localSave.lineage, sequence: localSave.lineage.sequence + localSave.seed.checkpoint.snapshot.head.sequence } });
    const recovered = sha(await decompressCloudText(encoded.snapshot));
    expect(recovered, "Journal alone restores the committed format-3 envelope").toBe(committed);
    const learning = learningHashes(localSave.state);
    expect(learning).toEqual(learningHashes((JSON.parse(committedText) as { gameState: GameState }).gameState));
    expect(learning).toEqual(learningHashes(session.state));
    expect({ committed, retryRequest }).toEqual(f.control);
    expect(learning).toEqual(f.learning);
    const rebaseAt = h.tasks.slice(taskStart).filter(task => task.kind === "journalRebase").map(task => task.through);
    expect({ requests: ack.rebaseRequests, engineCompactions: ack.engineCompactions, seedEncodes: ack.seedEncodes,
      seedWrites: ack.seedWrites, rebaseAt }).toEqual({ requests: 0, engineCompactions: 0, seedEncodes: 0, seedWrites: 0, rebaseAt: [] });
  } finally { h.close(); }
});

it("prepares and backs up a recovered usage-only prefix even when the snapshot is identical", async () => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy);
  let drain: LocalJournalDrain | undefined;
  try {
    const first = await h.open();
    await first.session.pulse(); await h.idle();
    const writerGeneration = first.coordinator.journalWriterGeneration;
    const campaign = first.session.metadata;
    first.session.detach(); first.coordinator.dispose();
    await h.idle();
    const baseline = (await h.store.head(h.key))!;
    const receipt = { receipt_id: "41000000-0000-4000-8000-000000000001", kind: "question" as const, occurred_at: new Date(epoch).toISOString() };
    drain = new LocalJournalDrain(h.store, h.key, baseline.owner, baseline.highWater, () => {});
    drain.acceptAdmitted({ delta: null, campaign, usageQuestions: [receipt], writerGeneration }, false);
    expect(await drain.drain(), "Usage-only row is durable").toBe(true);
    const rows = (await h.store.read(h.key))!.rows;
    expect(rows.length).toBe(1);
    expect(rows[0]!.delta === null).toBe(true);
    sealedHash(rows);

    const start = h.counts();
    const next = h.createCoordinator();
    expect(await next.open()).toBe(true);
    expect(next.pendingCandidate?.usageQuestions.length).toBe(1);
    expect(next.pendingCandidate?.snapshot.uncompressedSha256).toBe(copy.snapshot.uncompressedSha256);
    expect(await next.resumePendingForOpen()).toBe(true);
    const { session } = await h.mount(next);
    expect(await session.checkpointNow("purchase")).toBe(true);
    await h.idle();
    const work = since(start, h);
    expect(work.fullPreparations).toBeGreaterThan(0);
    expect(work.ticks).toBe(0);
    expect(work.commits).toBe(1);
    const request = requestOf(h.attempts[0]!);
    expect(request.snapshot.uncompressedSha256).toBe(copy.snapshot.uncompressedSha256);
    expect(request.usageQuestions.length).toBe(1);
    expect(sha(JSON.stringify(request.usageQuestions[0]))).toBe(sha(JSON.stringify(receipt)));
    expect(next.usageAcknowledged(receipt.receipt_id)).toBe(true);
  } finally { drain?.stop(); h.close(); }
});

it("fences a taken-over cloud writer and a stale journal append without retrying either", async () => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy);
  let stale: LocalJournalDrain | undefined;
  try {
    const { session, coordinator, command } = await h.open();
    await session.pulse(); await h.idle();
    expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed: 4, operationId: "clean-preparation.stale" }))).toBe(true);
    expect(await session.durable()).toBe(true);
    await h.idle();
    const prior = (await h.store.head(h.key))!;
    const writerGeneration = coordinator.journalWriterGeneration;
    const successor = await h.transport.acquire({ campaignId: h.scope.campaignId, expectedRevision: "1", expectedWriterGeneration: writerGeneration,
      operationId: "clean-preparation.takeover", writerToken: "b".repeat(64), takeover: true });
    expect(successor.writerGeneration !== writerGeneration).toBe(true);
    expect(await session.checkpointNow("purchase"), "Stale writer cannot commit").toBe(false);
    expect(session.syncView.failure).toBe("writer");
    expect(session.canExecute).toBe(false);
    expect(await coordinator.retry(true)).toBe(false);
    expect((await command({ type: "SET_SIMULATION_SPEED", speed: 2, operationId: "clean-preparation.fenced" })) === null).toBe(true);

    const { seed } = await recover(h);
    const next = await bindJournal(h.store, h.key, "public.clean-preparation.successor", { ...seed, writerGeneration: successor.writerGeneration }, h.codec);
    const before = h.counts();
    const errors: unknown[] = [];
    // Supply the current high-water so only the independent owner fence can reject this append.
    stale = new LocalJournalDrain(h.store, h.key, prior.owner, next.highWater, error => errors.push(error));
    stale.acceptAdmitted({ delta: null, campaign: seed.campaign, usageQuestions: [], writerGeneration }, false);
    expect(await stale.drain()).toBe(false);
    expect(errors.length).toBe(1);
    expect(stale.error).toMatchObject({ reason: "conflict" });
    await heartbeatsTo(h, session, 120_000);
    expect(since(before, h).appends).toBe(1);
    expect(h.attempts.length).toBe(1);
    expect(h.counts().commits).toBe(0);
    const after = (await h.store.head(h.key))!;
    expect(after.owner === next.owner && after.highWater === next.highWater && after.snapshotThrough === next.snapshotThrough).toBe(true);
  } finally { stale?.stop(); h.close(); }
});

it("prepares a fresh candidate against the newly confirmed revision and snapshot", async () => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy);
  const accepted = deferred(), release = deferred();
  try {
    const { session, coordinator, command } = await h.open();
    await session.pulse(); await h.idle();
    expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed: 4, operationId: "clean-preparation.base-one" }))).toBe(true);
    const commit = h.transport.commit.bind(h.transport);
    vi.spyOn(h.transport, "commit").mockImplementationOnce(async operation => {
      const receipt = await commit(operation);
      accepted.resolve();
      await release.promise;
      return receipt;
    });
    const firstBackup = session.checkpointNow("purchase");
    let start: ReturnType<PreparationHarness["counts"]>;
    try {
      expect(await Promise.race([accepted.promise.then(() => true), firstBackup.then(() => false)]), "First receipt remains in flight").toBe(true);
      expect(coordinator.confirmedRevision).toBe("1");
      expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed: 2, operationId: "clean-preparation.base-two" }))).toBe(true);
      expect(await session.durable()).toBe(true);
      await h.idle();
      start = h.counts();
    } finally { release.resolve(); }
    expect(await firstBackup).toBe(true);
    await h.idle();
    const confirmed = coordinator.confirmed!, first = requestOf(h.attempts[0]!);
    expect(confirmed.revision).toBe("2");
    expect(first.expectedRevision).toBe("1");
    expect(confirmed.snapshot.uncompressedSha256 === copy.snapshot.uncompressedSha256).toBe(false);
    expect(Boolean(coordinator.pendingCandidate)).toBe(false);
    expect(await session.checkpointNow("purchase")).toBe(true);
    await h.idle();
    const work = since(start, h), second = requestOf(h.attempts[1]!);
    expect(work.fullPreparations).toBeGreaterThan(0);
    expect(work.commits).toBe(1);
    expect(second.expectedRevision).toBe(confirmed.revision);
    expect(second.snapshot.uncompressedSha256 === confirmed.snapshot.uncompressedSha256).toBe(false);
    expect(coordinator.confirmedRevision).toBe("3");
    const saved = JSON.parse(await decompressCloudText(second.snapshot)) as { gameState: GameState };
    expect(stateHash(saved.gameState)).toBe(stateHash(session.state));
  } finally { release.resolve(); h.close(); }
});

it("keeps a playable opening adaptation eligible without any facility ticks", async () => {
  const { copy, concept } = await smallCopy(true);
  const h = preparationHarness(copy);
  try {
    const start = h.counts(), { session } = await h.open();
    expect(Object.hasOwn(session.state.learningHistories, concept)).toBe(true);
    expect(await session.checkpointNow("purchase")).toBe(true);
    await h.idle();
    const work = since(start, h);
    expect(work.appends).toBe(1);
    expect(work.fullPreparations).toBeGreaterThan(0);
    expect(work.ticks).toBe(0);
    expect(work.commits).toBe(1);
    const request = requestOf(h.attempts[0]!);
    expect(request.snapshot.uncompressedSha256 === copy.snapshot.uncompressedSha256).toBe(false);
    const saved = JSON.parse(await decompressCloudText(request.snapshot)) as { gameState: GameState };
    expect(learningHashes(saved.gameState)).toEqual(learningHashes(session.state));
  } finally { h.close(); }
});

it("keeps the force barrier and the exact sixty-second automatic cooldown", async () => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy);
  const entered = deferred(), release = deferred();
  try {
    const { session, command } = await h.open();
    const change = async (speed: 2 | 4, operationId: string) => {
      expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed, operationId }))).toBe(true);
    };
    await change(4, "clean-preparation.automatic");
    expect(await session.checkpointNow("day-end")).toBe(true);
    await h.idle();
    expect(h.counts().commits).toBe(1);
    await h.advance(1_000);
    await change(2, "clean-preparation.forced");
    expect(await session.checkpointNow("day-end")).toBe(true);
    expect(h.counts().commits).toBe(1);
    await change(4, "clean-preparation.force-barrier");
    const append = vi.mocked(h.store.append).getMockImplementation()!;
    vi.mocked(h.store.append).mockImplementationOnce(async (...args) => {
      entered.resolve(); await release.promise;
      return append(...args);
    });
    const forced = session.checkpointNow("purchase");
    try {
      expect(await Promise.race([entered.promise.then(() => true), forced.then(() => false)]), "Force reaches the captured append").toBe(true);
      expect(h.counts().commits, "Force waits for the captured append").toBe(1);
    } finally { release.resolve(); }
    expect(await forced).toBe(true);
    await h.idle();
    expect(h.counts().commits, "Force bypasses the automatic cooldown").toBe(2);
    await change(2, "clean-preparation.after-cooldown");
    await heartbeatsTo(h, session, 59_999);
    expect(await session.checkpointNow("day-end")).toBe(true);
    expect(h.counts().commits, "Automatic cooldown still holds one millisecond before expiry").toBe(2);
    await heartbeatsTo(h, session, 60_000);
    expect(await session.checkpointNow("day-end")).toBe(true);
    await h.idle();
    expect(h.counts().commits, "Automatic checkpoint allowed at sixty seconds").toBe(3);
  } finally { release.resolve(); h.close(); }
});
