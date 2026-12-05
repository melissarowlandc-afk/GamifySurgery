import { afterEach, expect, it, vi } from "vitest";
import { epoch, preparationHarness, smallCopy } from "./cleanJournalPreparation.testSupport";
import type { CloudGameSession } from "./gameSession";
import { loadCloudSnapshot, snapshotCopy } from "./snapshotCodec";
import { deferred } from "./syncTestSupport";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("checks the journal owner before skipping the first warm on a clean bind", async () => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy);
  try {
    const { session, coordinator } = await h.open();
    const data = (await h.store.read(h.key))!;
    await h.store.bind(h.key, "replacement", data.head, data.snapshot.seed, data.snapshot.sha256);
    const before = h.counts();
    await session.pulse();
    await h.idle();
    expect(h.counts().warmJobs - before.warmJobs).toBe(1);
    expect(h.counts().fullPreparations).toBe(before.fullPreparations);
    expect(h.counts().preparedWrites).toBe(before.preparedWrites);
    expect(coordinator.view.canExecute).toBe(false);
  } finally { h.close(); }
});

it("keeps the optional warm interval when a command follows the clean heartbeat", async () => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy);
  try {
    const { session, command } = await h.open();
    const before = h.counts();
    await h.advance(1000);
    await session.pulse();
    await h.idle();
    await h.advance(1000);
    expect(Boolean(await command({ type: "SET_PAUSED", paused: false, operationId: "proof.play" }))).toBe(true);
    expect(await session.durable()).toBe(true);
    for (const at of [15_000, 30_000, 45_000, 60_000, 60_999]) {
      await h.advance(at - h.clock.mono);
      await session.pulse();
      await h.idle();
    }
    expect(h.counts().appends - before.appends).toBe(1);
    expect(h.counts().fullPreparations).toBe(before.fullPreparations);
    await h.advance(1);
    await session.pulse();
    await h.idle();
    expect(h.counts().fullPreparations - before.fullPreparations).toBe(1);
    expect(h.counts().preparedWrites - before.preparedWrites).toBe(1);
  } finally { h.close(); }
});

it("warms a pending format-3 recovery even if the freshly bound journal has no rows", async () => {
  const { copy } = await smallCopy();
  const loaded = await loadCloudSnapshot({ ...copy, expectedCampaignId: copy.campaignId, expectedRevision: copy.revision });
  const newer = await snapshotCopy({ ...loaded.state, simulationSpeed: 2 }, loaded.campaign, copy.revision, epoch,
    { branchId: "pending-prefix", sequence: 1, parents: [copy.snapshot.uncompressedSha256] });
  const h = preparationHarness(copy);
  try {
    const coordinator = h.createCoordinator();
    expect(await coordinator.open()).toBe(true);
    expect(await coordinator.startWriter()).toBe(true);
    expect(coordinator.resume()).toBe(true);
    expect(await coordinator.stage({ saveFormat: 3, lineage: newer.lineage!, campaign: loaded.campaign, snapshot: newer.snapshot,
      evidence: { headerSha256: newer.evidence.header.uncompressedSha256, fromRecord: 0, toRecord: 0, records: [] }, usageQuestions: [] })).toBe(true);
    const { session } = await h.mount(coordinator);
    const before = h.counts();
    await session.pulse();
    await h.idle();
    expect(h.counts().appends).toBe(before.appends);
    expect(h.counts().fullPreparations - before.fullPreparations).toBe(1);
    expect(h.counts().preparedWrites - before.preparedWrites).toBe(1);
    expect(await session.checkpointNow("pause")).toBe(true);
    expect(coordinator.confirmed?.snapshot.uncompressedSha256).toBe(newer.snapshot.uncompressedSha256);
  } finally { h.close(); }
});

async function rebaseBeforeUpload(h: ReturnType<typeof preparationHarness>, session: CloudGameSession) {
  while (h.clock.mono < 300_000) {
    await h.advance(Math.min(15_000, 300_000 - h.clock.mono));
    await session.pulse();
    await h.idle();
  }
  expect(h.counts().rebaseRequests).toBe(1);
  expect(h.counts().commits).toBe(0);
}

it.each(["prefix advancement", "owner replacement"] as const)("uses the normal rebase fence after %s", async change => {
  const { copy } = await smallCopy();
  const h = preparationHarness(copy), received = deferred(), release = deferred();
  let backup: Promise<boolean> | undefined;
  try {
    const { session, command, coordinator } = await h.open();
    await h.advance(1000);
    expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed: 2, operationId: "proof.first" }))).toBe(true);
    expect(await session.durable()).toBe(true);
    await rebaseBeforeUpload(h, session);
    const data = (await h.store.read(h.key))!;
    expect(data.head.snapshotThrough).toBe(data.head.highWater);

    const commit = h.transport.commit;
    vi.spyOn(h.transport, "commit").mockImplementation(async op => {
      const receipt = await commit(op);
      received.resolve();
      await release.promise;
      return receipt;
    });
    backup = session.checkpointNow("pause");
    expect(await Promise.race([received.promise.then(() => true), backup.then(() => false)])).toBe(true);

    if (change === "prefix advancement") {
      expect(Boolean(await command({ type: "SET_SIMULATION_SPEED", speed: 4, operationId: "proof.following" }))).toBe(true);
      expect(await session.durable()).toBe(true);
    } else {
      await h.store.bind(h.key, "replacement", data.head, data.snapshot.seed, data.snapshot.sha256);
    }
    const changed = (await h.store.head(h.key))!;
    expect(changed.highWater).toBeGreaterThan(data.head.highWater);
    release.resolve();
    expect(await backup).toBe(true);
    await h.idle();

    expect(coordinator.confirmedRevision).toBe("2");
    expect(h.counts().commits).toBe(1);
    expect(h.counts().rebaseRequests).toBe(2);
    const after = (await h.store.head(h.key))!;
    expect(after.owner).toBe(changed.owner);
    expect(after.highWater).toBe(changed.highWater);
    expect(after.snapshotThrough).toBe(changed.highWater);
    expect(h.counts().seedWrites).toBe(change === "prefix advancement" ? 2 : 1);
  } finally {
    release.resolve();
    await backup;
    h.close();
  }
});
