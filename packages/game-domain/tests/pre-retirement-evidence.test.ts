import { expect, it, vi } from "vitest";
import { serializeSnapshotState } from "../../../apps/player/src/session/cloud/snapshotNumberRecovery";
import { applyGameEvidenceCommand, compactGameState, createGameEvidenceCheckpoint, gameEvidenceDelta,
  type GameEvidenceRecord, type GameState } from "../src";
import * as capture from "../src/game-evidence-capture";
import { departingTripId, evidenceClinic, fingerprintsFor, fsrsBytes, guardedEncounterId, guardedServiceId, linkedTripId,
  sha256, sharedFingerprints, tickCommands, withMovingStaff } from "./pre-retirement-evidence.fixture";

const retiredKinds = ["retired-encounter", "retired-service", "retired-retail", "retired-actor", "retired-order"] as const;
const roomAndStaff = ["rooms", "employees"] as const;

function runTicks(opening: GameState, afterTick?: (facilityTick: number, index: number) => void) {
  let checkpoint = createGameEvidenceCheckpoint(opening);
  return tickCommands(opening).map((command, index) => {
    const result = applyGameEvidenceCommand(checkpoint, command);
    afterTick?.(result.state.facilityTick, index);
    const delta = gameEvidenceDelta(checkpoint, result.checkpoint);
    checkpoint = result.checkpoint;
    return { command, state: result.state, delta };
  });
}

function retiredCounts(records: readonly GameEvidenceRecord[]) {
  return retiredKinds.map(kind => records.filter(record => record.kind === kind).length);
}

function proofInputs(state: GameState) {
  return [state.encounters, state.serviceOperations, state.retailOperations, state.retailExternalActors,
    state.retailOrders, state.serviceIncomeReceipts, state.operationReceipts, state.events,
    state.employeeDiscussions, state.levelFive?.inspection, fsrsBytes(state)];
}

function recordValue(record: GameEvidenceRecord) {
  return record.value as Record<string, unknown>;
}

function assertTickFacts(ticks: ReturnType<typeof runTicks>, opening: GameState) {
  expect(ticks.map(({ delta }) => retiredCounts(delta.records))).toEqual([[2, 2, 1, 2, 2], [0, 0, 1, 1, 0]]);
  for (const [i, { command, state, delta }] of ticks.entries()) {
    expect(state.facilityTick).toBe(opening.facilityTick + i + 1);
    expect(state.operationReceipts[command.operationId]?.status).toBe("applied");
    const income = delta.records.filter(record => record.kind === "income");
    expect(income.map(recordValue)).toMatchObject([{ completedAtFacilityTick: state.facilityTick,
      actorId: `public.retirement.buying.${i}`, netCashDelta: 4 }]);
    const receiptIndex = delta.records.findIndex(record => record.kind === "operation" &&
      recordValue(record).operationId === command.operationId);
    expect(receiptIndex).toBeGreaterThan(delta.records.indexOf(income[0]!));
    expect(state.encounters[guardedEncounterId]?.lifecycle).toBe("resolved");
    expect(state.openChartEncounterId).toBe(guardedEncounterId);
    expect(state.serviceOperations.find(row => row.id === guardedServiceId)?.status).toBe("completed");
    expect(state.retailExternalActors.find(row => row.id === "public.retirement.buying.0")?.linkedServiceOperationId)
      .toBe(guardedServiceId);
    expect(state.retailOperations.find(row => row.id === linkedTripId)?.status).toBe("completed");
    expect(delta.records.filter(record => retiredKinds.some(kind => kind === record.kind)).map(recordValue).map(row => row.id))
      .not.toContain(guardedServiceId);
  }
  const last = ticks[1]!;
  expect(last.state.retailOperations.some(row => row.id === departingTripId)).toBe(false);
  expect(last.delta.records.find(record => record.kind === "retired-retail")?.value).toMatchObject({
    id: departingTripId, status: "completed", completedAtFacilityTick: last.state.facilityTick, location: { x: -1, y: 32 },
  });
  expect(last.delta.records.find(record => record.kind === "retired-actor")?.value).toMatchObject({
    id: "public.retirement.departing", lifecycle: "departed", activeRetailOperationId: null, location: null,
  });
}

function probeCapture() {
  const observations: Array<{ facilityTick: number; rooms: number; employees: number }> = [];
  const observe = capture.withGameEvidenceObserver;
  const spy = vi.spyOn(capture, "withGameEvidenceObserver").mockImplementation((observer, operation) => observe({
    ...observer,
    beforeRetirement(state) {
      // Count distinct row indices read either by traversal or by descriptors.
      // These views exist only inside the capture callback. No reducer, later
      // projection, or retirement selector reads the instrumented arrays.
      const read = { rooms: new Set<string>(), employees: new Set<string>() };
      const watched = Object.fromEntries(roomAndStaff.map(branch => {
        const rows = state[branch];
        if (!Array.isArray(rows)) return [branch, rows];
        const mark = (key: PropertyKey) => {
          if (typeof key === "string" && /^(0|[1-9]\d*)$/.test(key) && Number(key) < rows.length) read[branch].add(key);
        };
        return [branch, new Proxy(rows as readonly unknown[], {
          get(target, key, receiver) { mark(key); return Reflect.get(target, key, receiver); },
          getOwnPropertyDescriptor(target, key) { mark(key); return Reflect.getOwnPropertyDescriptor(target, key); },
        })];
      }));
      observer.beforeRetirement(new Proxy(state, {
        get(target, key, receiver) {
          if (key === "rooms" || key === "employees") return watched[key];
          return Reflect.get(target, key, receiver);
        },
        getOwnPropertyDescriptor(target, key) {
          const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
          if (descriptor?.configurable && "value" in descriptor && (key === "rooms" || key === "employees")) {
            return { ...descriptor, value: watched[key] };
          }
          return descriptor;
        },
      }));
      observations.push({ facilityTick: state.facilityTick, rooms: read.rooms.size, employees: read.employees.size });
    },
  }, operation));
  return { spy, observations };
}

it("does no pre-retirement evidence work on unrelated room and staff rows as the clinic grows", () => {
  const small = evidenceClinic();
  const large = withMovingStaff(small, 17);
  expect(large.rooms.length - small.rooms.length).toBe(96);
  expect(large.employees.length - small.employees.length).toBe(16);
  expect(proofInputs(large)).toEqual(proofInputs(small));
  const { spy, observations } = probeCapture();
  const runObservedTicks = (opening: GameState) => {
    const callsBefore = spy.mock.calls.length;
    return runTicks(opening, (facilityTick, index) => {
      expect(spy, `evidence observer calls through tick ${facilityTick}`).toHaveBeenCalledTimes(callsBefore + index + 1);
      expect(observations, `beforeRetirement callbacks through tick ${facilityTick}`).toHaveLength(index + 1);
      expect(observations[index]?.facilityTick, "observed facility tick").toBe(facilityTick);
    });
  };
  let smallTicks: ReturnType<typeof runTicks>;
  let largeTicks: ReturnType<typeof runTicks>;
  let smallVisits: typeof observations;
  try {
    smallTicks = runObservedTicks(small);
    smallVisits = observations.splice(0);
    largeTicks = runObservedTicks(large);
  } finally {
    spy.mockRestore();
  }
  assertTickFacts(smallTicks, small);
  assertTickFacts(largeTicks, large);
  expect(largeTicks.map(({ state }) => state.employees.map(employee => employee.pathIndex)))
    .toEqual([Array(17).fill(2), Array(17).fill(4)]);
  const facts = (ticks: ReturnType<typeof runTicks>) => ticks.map(({ delta }) =>
    delta.records.filter(record => record.kind === "income" || record.kind === "operation" || retiredKinds.some(kind => kind === record.kind)));
  expect(facts(largeTicks)).toEqual(facts(smallTicks));
  for (const [opening, observed] of [[small, smallTicks], [large, largeTicks]] as const) {
    expect(sha256(JSON.stringify(observed)), "capture probes preserve state and delta bytes")
      .toBe(sha256(JSON.stringify(runTicks(opening))));
  }
  const all = [...smallVisits, ...observations];
  expect(all.reduce((sum, counts) => sum + counts.rooms + counts.employees, 0),
    `${all.length} beforeRetirement observations. Rows read per tick (rooms/employees), ` +
    `${small.rooms.length}/${small.employees.length} opening: ${JSON.stringify(smallVisits)}, ` +
    `${large.rooms.length}/${large.employees.length} opening: ${JSON.stringify(observations)}`).toBe(0);
});

it("preserves the exact ordered evidence, journal patches, format-3 state and FSRS through retirement", () => {
  const opening = evidenceClinic();
  const ticks = runTicks(opening);
  const pins = fingerprintsFor(sha256(serializeSnapshotState(opening)));
  assertTickFacts(ticks, opening);
  expect(opening.simulationSpeed).toBe(4);
  expect(opening.reviewIntents).toHaveLength(1);
  for (const { state } of ticks) expect(fsrsBytes(state) === fsrsBytes(opening)).toBe(true);
  expect({
    ids: sha256(JSON.stringify(ticks.map(({ delta }) => delta.records.map(record => record.id)))),
    records: sha256(JSON.stringify(ticks.map(({ delta }) => delta.records))),
    patches: sha256(JSON.stringify(ticks.map(({ delta }) => delta.patches))),
    format3: sha256(JSON.stringify(ticks.map(({ state }) => serializeSnapshotState(compactGameState(state))))),
    fsrs: sha256(fsrsBytes(opening)),
  }).toEqual({ ...sharedFingerprints.evidence, format3: pins.tickFormat3 });
});
