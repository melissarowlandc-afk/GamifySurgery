import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, vi } from "vitest";
import {
  applyGameEvidenceCommand, createGameEvidenceCheckpoint, createInitialGameState, deserializeGameState,
  PROTOTYPE_DOMAIN_CONTEXT, type GameCommand, type GameState,
} from "@gamify-surgery/game-domain";
import * as domain from "@gamify-surgery/game-domain";
import { cloudCampaignStorageKey } from "../accountStorageKey";
import * as journalEncoding from "../journalEncoding";
import { journalRowText, type JournalRow } from "../localJournal";
import { SessionActions } from "../sessionActions";
import { MemoryCloudCache } from "./cache";
import { decompressCloudText } from "./codecCompression";
import { logicalJsonText, type CodecJson } from "./codecJson";
import { codecTestCampaign } from "./codecTestSupport";
import type { CloudCodecTask } from "./codecTasks";
import { cloudCodec, CloudCodecWorker } from "./codecWorker";
import { FakeCloudCodecWorker } from "./codecWorkerTestSupport";
import { CloudSyncCoordinator } from "./coordinator";
import { MemoryCloudEntryStore } from "./entryStorage";
import { FakeCloudServer } from "./fakeTransport";
import { CloudGameSession } from "./gameSession";
import type { OperationalEnginePort } from "./operationalEngineClient";
import { nativeOperationalEngineTestPort } from "./operationalEngineNativeTestSupport";
import * as snapshots from "./snapshotCodec";
import { completeSnapshotLearning } from "./snapshotLearning";
import { serializeSnapshotState } from "./snapshotNumberRecovery";
import { deferred, TestCloudClock } from "./syncTestSupport";
import { nativeWorkIdle } from "./tickAdmissionCadenceTestSupport";
import type { CloudCommitRequest, CloudConfirmed, CloudFrozenOperation, CloudTransport } from "./transport";

export const epoch = 1_800_000_000_000;
export const context = PROTOTYPE_DOMAIN_CONTEXT;
export const tickMs = context.balanceRelease.clock.realMillisecondsPerFacilityMinuteAt1x / 4;
export const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const canonical = (value: unknown) => logicalJsonText(JSON.parse(JSON.stringify(value)) as CodecJson);
export const stateHash = (state: GameState) => sha(logicalJsonText(JSON.parse(serializeSnapshotState(state)) as CodecJson));

export function learningHashes(state: GameState) {
  const histories = Object.entries(state.learningHistories);
  return {
    cards: sha(canonical(Object.fromEntries(histories.map(([id, history]) => [id, history.card])))),
    reviews: sha(canonical([state.learningHistories, state.reviewIntents])),
    due: sha(canonical(Object.fromEntries(histories.map(([id, history]) => [id, history.card.dueAtMs])))),
  };
}

export function sealedHash(rows: readonly JournalRow[]) {
  const mismatches = rows.filter(row => sha(journalRowText(row)) !== row.sha256).length;
  expect(mismatches, "Sealed row checksum mismatches").toBe(0);
  return sha(JSON.stringify(rows));
}

export function requestOf(operation: CloudFrozenOperation): CloudCommitRequest {
  expect(sha(operation.requestText), "Immutable request checksum").toBe(operation.requestSha256);
  return JSON.parse(operation.requestText) as CloudCommitRequest;
}

export async function portableRequestHash(request: CloudCommitRequest) {
  expect(request.saveFormat).toBe(3);
  expect(request.evidence.records.length).toBe(0);
  expect(Boolean(request.legacyBaseSnapshot)).toBe(false);
  const snapshot = await decompressCloudText(request.snapshot);
  // Within a run the exact frozen bytes include the token and compressed body.
  // Across platforms pin the logical request with verified, uncompressed bytes.
  const { writerToken: _leaseSecret, snapshot: _packed, ...metadata } = request;
  return sha(canonical({ ...metadata, snapshot }));
}

const lineage = { branchId: "public.clean-preparation.base", sequence: 0, parents: [] };
let publicCopy: Promise<CloudConfirmed> | undefined;
export function levelFiveCopy() {
  return publicCopy ??= (async () => {
    const fixture = new URL("../../../../../tests/fixtures/level-five-integration-checkpoints-20261012.json", import.meta.url);
    const source = JSON.stringify(JSON.parse(readFileSync(fixture, "utf8"))["integration-running"]);
    const state = { ...deserializeGameState(source), paused: false, simulationSpeed: 4 as const };
    // One historical tick in the fixture makes the opening hash distinguish the
    // two supported bases. The observed session opens a confirmed paused copy.
    const played = applyGameEvidenceCommand(createGameEvidenceCheckpoint(state), {
      type: "ADVANCE_TICK", operationId: "clean-preparation.fixture", advancedAtRealMs: epoch - tickMs,
    }, context).state;
    expect(played.facilityTick - state.facilityTick).toBe(1);
    return snapshots.snapshotCopy(completeSnapshotLearning({ ...played, paused: true }), codecTestCampaign(source), "1", epoch, lineage);
  })();
}

export async function smallCopy(adapt = false) {
  const state = createInitialGameState(undefined, { campaignId: "public.clean-preparation", campaignSeed: "clean-preparation", createdAtRealMs: epoch });
  state.paused = true;
  const compatible = completeSnapshotLearning(state);
  const concept = Object.keys(compatible.learningHistories)[0]!;
  if (adapt) {
    const { [concept]: _oldCard, ...remaining } = compatible.learningHistories;
    compatible.learningHistories = remaining;
  }
  const campaign = codecTestCampaign(serializeSnapshotState(compatible));
  return { copy: await snapshots.snapshotCopy(compatible, campaign, "1", epoch, lineage), concept };
}

function observeEngine() {
  let ticks = 0, compactions = 0;
  const replies = new Set<number>();
  let heldTick: { id?: number; received: ReturnType<typeof deferred>; deliver?: () => void } | undefined;
  return {
    ticks: () => ticks,
    compactions: () => compactions,
    busy: () => replies.size > 0,
    holdNextTick() {
      const held = { received: deferred() } as NonNullable<typeof heldTick>;
      heldTick = held;
      return { received: held.received.promise, release: () => {
        if (heldTick !== held) return;
        heldTick = undefined;
        held.deliver?.();
      } };
    },
    createPort(): OperationalEnginePort {
      const native = nativeOperationalEngineTestPort();
      const port: OperationalEnginePort = {
        onmessage: null, onerror: null, onmessageerror: null,
        terminate: () => { replies.clear(); native.terminate(); },
        postMessage(request) {
          replies.add(request.id);
          if (request.kind === "compact") compactions++;
          if (request.kind === "command" && request.command.type === "ADVANCE_TICK") {
            ticks++;
            if (heldTick && heldTick.id === undefined) heldTick.id = request.id;
          }
          native.postMessage(request);
        },
      };
      native.onmessage = event => {
        if ("kind" in event.data) {
          replies.delete(event.data.id);
          if (heldTick && event.data.id === heldTick.id) {
            heldTick.deliver = () => port.onmessage?.(event);
            heldTick.received.resolve();
            return;
          }
        }
        port.onmessage?.(event);
      };
      native.onerror = event => port.onerror?.(event);
      native.onmessageerror = event => port.onmessageerror?.(event);
      return port;
    },
  };
}

export function preparationHarness(confirmed: CloudConfirmed) {
  const clock = new TestCloudClock();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(clock.wall);
  let uuid = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`);
  const cache = new MemoryCloudCache(), entryStore = new MemoryCloudEntryStore(), store = cache.journal;
  const scope = { backendId: "public.clean-preparation", accountId: "public.clean-preparation", campaignId: confirmed.campaignId };
  const key = cloudCampaignStorageKey(scope);
  const server = new FakeCloudServer(clock.wallNow);
  server.setAccess(scope.accountId, { snapshotSaves: true });
  server.seed(scope.accountId, confirmed);
  const attempts: CloudFrozenOperation[] = [];
  const renewAt: number[] = [];
  const inner = server.transport(scope.accountId);
  const transport: CloudTransport = { ...inner,
    commit(operation) { attempts.push(structuredClone(operation)); return inner.commit(operation); },
    renew(lease) { renewAt.push(clock.mono); return inner.renew(lease); },
  };

  // The memory store is process-local. Use the existing worker message test
  // port for the real codec dispatcher, and a dedicated native engine worker.
  const codec = new CloudCodecWorker(() => {
    const port = new FakeCloudCodecWorker();
    port.release();
    return port;
  });
  const engine = observeEngine();
  let io = 0, seedWrites = 0, engineFailures = 0;
  const tasks: { kind: CloudCodecTask["kind"]; through?: number }[] = [];
  for (const executor of [codec, cloudCodec]) {
    const run = executor.run.bind(executor);
    vi.spyOn(executor, "run").mockImplementation(((task: CloudCodecTask) => {
      tasks.push(task.kind === "journalRebase" ? { kind: task.kind, through: task.input.through } : { kind: task.kind });
      io++;
      return run(task).finally(() => { io--; });
    }) as typeof executor.run);
  }
  const append = store.append.bind(store);
  const appends = vi.spyOn(store, "append").mockImplementation(async (...args) => {
    io++;
    try { return await append(...args); } finally { io--; }
  });
  const compact = store.compact.bind(store);
  vi.spyOn(store, "compact").mockImplementation(async (key, owner, through, seed, checksum, packed) => {
    const before = store.data.get(key)?.snapshots.get(through);
    await compact(key, owner, through, seed, checksum, packed);
    const after = store.data.get(key)?.snapshots.get(through);
    if (after && after !== before) seedWrites++;
  });
  const preparedWrites = vi.spyOn(store, "prepare");
  // Count whole-state journal reconstruction at the imported domain seam.
  // A cheap eligibility job can still reach the codec without doing this work.
  const preparations = vi.spyOn(domain, "restoreGameEvidenceJournal");
  const encodes = vi.spyOn(snapshots, "encodeCloudSnapshot");
  const journalEncodes = vi.spyOn(journalEncoding, "encodeJournalValue");
  const counts = () => ({
    ticks: engine.ticks(), appends: appends.mock.calls.length, fullPreparations: preparations.mock.calls.length,
    warmJobs: tasks.filter(task => task.kind === "journalWarm").length, snapshotEncodes: encodes.mock.calls.length,
    preparedWrites: preparedWrites.mock.calls.length, rebaseRequests: tasks.filter(task => task.kind === "journalRebase").length,
    seedEncodes: journalEncodes.mock.calls.filter(([value]) => value && typeof value === "object" && "checkpoint" in value).length,
    seedWrites, engineCompactions: engine.compactions(), commits: server.operationCount(scope.accountId), renewals: renewAt.length,
  });

  let operation = 0;
  const coordinators: CloudSyncCoordinator[] = [], sessions: CloudGameSession[] = [];
  function createCoordinator() {
    const coordinator = new CloudSyncCoordinator({ scope, cache, entryStore, transport, clock, codec, enabled: true,
      newOperationId: () => `clean-preparation.cloud.${++operation}` });
    coordinators.push(coordinator);
    return coordinator;
  }
  const idle = () => nativeWorkIdle(() => io > 0 || engine.busy());
  async function mount(coordinator: CloudSyncCoordinator) {
    const session = await CloudGameSession.create(coordinator, undefined, undefined, {
      operational: { createPort: engine.createPort, diagnose: code => { if (code.startsWith("engine-")) engineFailures++; } },
    });
    sessions.push(session);
    const actions = new SessionActions(true);
    session.bindCommandActions(actions);
    await idle();
    const command = actions.action(function* (input: GameCommand) {
      return (yield session.executeControllerCommand(input, context)) as GameState | null;
    });
    return { session, actions, command, coordinator };
  }
  async function open() {
    const coordinator = createCoordinator();
    expect(await coordinator.open(), "Verified account open").toBe(true);
    expect(await coordinator.startWriter(), "Initial writer acquisition").toBe(true);
    expect(coordinator.resume(), "Account command authority").toBe(true);
    return mount(coordinator);
  }
  async function advance(ms: number) {
    clock.advance(ms);
    await vi.advanceTimersByTimeAsync(ms);
    await idle();
  }
  return { cache, store, key, scope, clock, server, transport, codec, engine, engineFailures: () => engineFailures, counts, tasks, renewAt, attempts,
    createCoordinator, mount, open, idle, advance,
    close() {
      for (const session of sessions.reverse()) session.dispose();
      for (const coordinator of coordinators.reverse()) coordinator.dispose();
      codec.dispose();
    },
  };
}

export type PreparationHarness = ReturnType<typeof preparationHarness>;
export function since(before: ReturnType<PreparationHarness["counts"]>, h: PreparationHarness) {
  const now = h.counts();
  for (const key of Object.keys(now) as (keyof typeof now)[]) now[key] -= before[key];
  return now;
}
