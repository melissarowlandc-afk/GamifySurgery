import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { deserializeGameState, hasOutstandingDiagnosticWork, serializeGameState, type GameState } from "../src";
import * as priority from "../src/diagnosticCandidatePriority";
import { withFacilityRouteGraphBuildObserverForTest } from "../src/facilityNavigation";
import * as settledQueries from "../src/settledStateQueries";
import { operatingRoom } from "./fors-eight-ors.fixture";
import {
  editMriDoor, mriVisit, replaceAvailablePeriopNurse, routineVisits, runningOrs, saturatedOrClinic, startMri, waitingForOr, type OrCount,
} from "./diagnostic-calendar-forecast.fixture";

const windowMinutes = 48;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const fingerprint = (rows: readonly unknown[]) => digest(JSON.stringify(rows));

function openForecast(state: GameState) {
  const plan = mriVisit(state).diagnosticTiming;
  expect(plan, "The MRI visit has accepted diagnostic work").toBeDefined();
  expect(hasOutstandingDiagnosticWork(plan!)).toBe(true);
  return plan!;
}

function captureCalendar(count: OrCount) {
  const clinic = saturatedOrClinic(count);
  const opening = clinic.state;
  const queue = waitingForOr(opening).sort((a, b) => a.nextPhaseReadyAtFacilityTick! - b.nextPhaseReadyAtFacilityTick! ||
    a.createdAtFacilityTick - b.createdAtFacilityTick || a.id.localeCompare(b.id));
  const queuedIds = queue.map(operation => operation.id);
  const running = runningOrs(opening);
  const occupied = [...running, ...queue];
  expect(new Set(running.flatMap(operation => operation.reservedRoomInstanceIds)).size).toBe(count);
  expect(queue).toHaveLength(2);
  expect(occupied).toHaveLength(count + 2);
  expect(occupied.every(operation => operation.periopBedReservation)).toBe(true);
  expect(new Set(occupied.map(({ periopBedReservation: bed }) => bed!.roomInstanceId + ":" + bed!.bedId)).size).toBe(count + 2);

  startMri(clinic);
  const mriId = mriVisit(clinic.state).id;
  openForecast(clinic.state);
  const saveHashes: string[] = [];
  const forecasts: string[] = [];
  const work: { tick: number; routes: number; rankedOrAlternatives: number; graphBuilds: number }[] = [];
  const witnesses = [];
  let checkpoint: { bytes: number; beforeSha256: string; reopenedSha256: string } | undefined;
  let replacement: ReturnType<typeof replaceAvailablePeriopNurse> | undefined;

  // Count actual alternatives presented for OR ranking and diagnostic route
  // requests including cache hits. These spies call through to the real modules.
  const rank = vi.spyOn(priority, "preferAvailableHomeStaff");
  const query = vi.spyOn(settledQueries, "settledStateQuery");
  try {
    for (let minute = 0; minute < windowMinutes; minute++) {
      if (minute === 5) editMriDoor(clinic);
      if (minute === 10) replacement = replaceAvailablePeriopNurse(clinic);
      if (minute === 16) {
        const bytes = serializeGameState(clinic.state);
        clinic.state = deserializeGameState(bytes);
        const reopened = serializeGameState(clinic.state);
        // The codec normalizes property order on first load. Check all saved
        // values and pin the exact wire bytes on both sides of that boundary.
        expect(JSON.parse(reopened)).toEqual(JSON.parse(bytes));
        expect(Buffer.byteLength(reopened)).toBe(Buffer.byteLength(bytes));
        expect(digest(serializeGameState(deserializeGameState(reopened)))).toBe(digest(reopened));
        checkpoint = { bytes: Buffer.byteLength(bytes), beforeSha256: digest(bytes), reopenedSha256: digest(reopened) };
      }
      rank.mockClear();
      query.mockClear();
      const before = clinic.state.facilityTick;
      let graphBuilds = 0;
      withFacilityRouteGraphBuildObserverForTest(() => graphBuilds++, () => clinic.tick());
      const state = clinic.state;
      expect(state.facilityTick).toBe(before + 1);
      expect(runningOrs(state)).toHaveLength(count);
      expect(waitingForOr(state).map(row => row.id).sort()).toEqual([...queuedIds].sort());
      work.push({
        tick: state.facilityTick,
        routes: query.mock.calls.filter(([, , namespace]) => namespace.description === "diagnostic-route").length,
        rankedOrAlternatives: rank.mock.calls.reduce((sum, [options]) =>
          sum + options.filter(option => option.resource?.roomDefinitionId === operatingRoom).length, 0),
        graphBuilds,
      });
      const plan = openForecast(state);
      forecasts.push(fingerprint([plan]));
      saveHashes.push(digest(serializeGameState(state)));
      if (minute === 0 || minute === windowMinutes - 1) {
        witnesses.push({
          tick: state.facilityTick,
          phases: plan.phases.map(({ kind, status, resource, forecast }) =>
            [kind, status, resource?.roomInstanceId ?? null, resource?.employeeIds ?? [],
              forecast.readyAtTick, forecast.startsAtTick, forecast.endsAtTick]),
        });
      }
    }
  } finally {
    query.mockRestore();
    rank.mockRestore();
  }

  // Observe the queued visitors' actual room, nurse and provider decisions when
  // they enter the OR, and run the accepted work through its single settlement.
  const arrivals = new Map<string, readonly [number, number | null, string[], string[], string | undefined]>();
  const recoveryAssignments = new Map<string, readonly [number, string]>();
  const settleBy = clinic.state.facilityTick + 300;
  while (clinic.state.facilityTick < settleBy) {
    for (const operation of runningOrs(clinic.state)) {
      if (!queuedIds.includes(operation.id) || arrivals.has(operation.id)) continue;
      const provider = operation.providerReservation;
      arrivals.set(operation.id, [operation.phaseStartedAtFacilityTick!, operation.phaseEndsAtFacilityTick,
        operation.reservedRoomInstanceIds, operation.reservedEmployeeIds, provider?.kind === "employee" ? provider.employeeId : provider?.kind]);
    }
    for (const operation of routineVisits(clinic.state)) {
      const nurse = operation.periopNurseAttention?.tasks.find(task => task.kind === "post_op")?.employeeId;
      if (nurse && !recoveryAssignments.has(operation.id)) recoveryAssignments.set(operation.id, [clinic.state.facilityTick, nurse]);
    }
    if (clinic.state.serviceIncomeReceipts.length === count + 3) break;
    clinic.tick();
  }
  expect([...arrivals.keys()]).toEqual(queuedIds);
  expect(recoveryAssignments.size).toBe(count + 2);
  expect([...recoveryAssignments.values()].map(([, nurse]) => nurse)).toContain(replacement?.employeeId);
  clinic.tick();
  clinic.tick();
  const { state } = clinic;
  const receipts = state.serviceIncomeReceipts;
  expect(receipts).toHaveLength(count + 3);
  expect(new Set(receipts.map(row => row.transactionKey)).size).toBe(receipts.length);
  for (const operation of [...routineVisits(state), mriVisit(state)]) {
    const payments = receipts.filter(row => row.actorId === operation.id);
    expect(payments, operation.id).toHaveLength(1);
    expect(payments[0]).toMatchObject({ incomeLineId: operation.incomeLineId, grossAmount: operation.quoteFee, netCashDelta: operation.quoteFee });
  }

  return {
    work,
    behavior: {
      openingTick: opening.facilityTick,
      queue: queue.map(operation => [operation.id, operation.nextPhaseReadyAtFacilityTick]),
      replacement, checkpoint, witnesses,
      saveHistorySha256: fingerprint(saveHashes),
      forecastHistorySha256: fingerprint(forecasts),
      queuedDispatch: [...arrivals],
      recoveryAssignments: [...recoveryAssignments],
      mriPayment: receipts.filter(row => row.actorId === mriId).map(row => [row.completedAtFacilityTick, row.grossAmount]),
      receiptSha256: fingerprint(receipts),
      closingCashCents: state.cashCents,
    },
  };
}

const traces = new Map<OrCount, ReturnType<typeof captureCalendar>>();

function trace(count: OrCount) {
  const previous = traces.get(count);
  if (previous) return previous;
  const result = captureCalendar(count);
  traces.set(count, result);
  return result;
}

// Captured before the calendar optimization. The four-OR trace also
// matched the SHA-verified release-69 sources, including the codec boundary.
const accepted = {
  4: {
    openingTick: 112,
    queue: [["service-operation.4", 111], ["service-operation.5", 112]],
    replacement: { previous: "fors.staff.periop_nurse.1", employeeId: "forecast.periop.replacement" },
    checkpoint: {
      bytes: 500335,
      beforeSha256: "6add48b9f8f0335cff6ddea4ae20f4c3aca02f84b7d0bf63f5c02fc9fcf8e539",
      reopenedSha256: "503d261ea5102bb4e6fedf60b97c67a11445f8f7b26d649a28ac2e63c04cf246",
    },
    witnesses: [
      { tick: 113, phases: [
        ["acquisition", "queued", "forecast.mri", ["fors.staff.imaging_technician.1"], 112, 132, 192],
        ["interpretation", "pending", null, [], 192, 192, 222],
        ["patient_return", "pending", null, [], 192, 212, 212],
      ] },
      { tick: 160, phases: [
        ["acquisition", "active", "forecast.mri", ["fors.staff.imaging_technician.1"], 112, 153, 213],
        ["interpretation", "pending", null, [], 213, 213, 243],
        ["patient_return", "pending", null, [], 213, 234, 234],
      ] },
    ],
    saveHistorySha256: "156875b1d383940d2456858351d270b00b6647ef45c2a48971217cb5cddf8df8",
    forecastHistorySha256: "1ec89ef04b6c26dd8e71636616205e42cd2500754c1bbcaa1b446c32a2be5c20",
    queuedDispatch: [
      ["service-operation.4", [222, 342, ["fors.or.3"], ["fors.staff.or_nurse.3"], "fors.staff.surgeon.1"]],
      ["service-operation.5", [224, 344, ["fors.or.1"], ["fors.staff.or_nurse.1"], "fors.staff.surgeon.2"]],
    ],
    recoveryAssignments: [
      ["service-operation.1", [222, "forecast.periop.replacement"]],
      ["service-operation.0", [224, "fors.staff.periop_nurse.6"]],
      ["service-operation.2", [231, "fors.staff.periop_nurse.7"]],
      ["service-operation.3", [240, "fors.staff.periop_nurse.8"]],
      ["service-operation.4", [345, "fors.staff.periop_nurse.2"]],
      ["service-operation.5", [349, "fors.staff.periop_nurse.4"]],
    ],
    mriPayment: [[213, 240]],
    receiptSha256: "0969fe540bcf5cb6aa8e600f0c06eab875ff2f796e5e5e16cc2eb8dd934ef7bc",
    closingCashCents: 6_838_000,
  },
  8: {
    openingTick: 124,
    queue: [["service-operation.9", 111], ["service-operation.8", 112]],
    replacement: { previous: "fors.staff.periop_nurse.1", employeeId: "forecast.periop.replacement" },
    checkpoint: {
      bytes: 537963,
      beforeSha256: "7b2d6c9b16780652197903c7fcb021eb07abdb35deb641d8965f42a9a4080b71",
      reopenedSha256: "39ea32f2b94dae5db357ccbe5455ce27f1d29c1a4fed0682c2a032e35694de75",
    },
    witnesses: [
      { tick: 125, phases: [
        ["acquisition", "queued", "forecast.mri", ["fors.staff.imaging_technician.1"], 124, 144, 204],
        ["interpretation", "pending", null, [], 204, 204, 234],
        ["patient_return", "pending", null, [], 204, 224, 224],
      ] },
      { tick: 172, phases: [
        ["acquisition", "active", "forecast.mri", ["fors.staff.imaging_technician.1"], 124, 165, 225],
        ["interpretation", "pending", null, [], 225, 225, 255],
        ["patient_return", "pending", null, [], 225, 246, 246],
      ] },
    ],
    saveHistorySha256: "d038611a0c7fc26861c95422700b741b53d6ec2d2c04012ef00103b2941a7dc6",
    forecastHistorySha256: "55cf45e1f6e969d9d6018cf9d1fadcaac55d5a2f60aab40e9833a5a2866a49bc",
    queuedDispatch: [
      ["service-operation.9", [225, 345, ["fors.or.1"], ["fors.staff.or_nurse.1"], "fors.staff.surgeon.2"]],
      ["service-operation.8", [229, 349, ["fors.or.3"], ["fors.staff.or_nurse.3"], "fors.staff.surgeon.1"]],
    ],
    recoveryAssignments: [
      ["service-operation.0", [221, "forecast.periop.replacement"]],
      ["service-operation.5", [223, "fors.staff.periop_nurse.7"]],
      ["service-operation.2", [228, "fors.staff.periop_nurse.8"]],
      ["service-operation.4", [237, "fors.staff.periop_nurse.2"]],
      ["service-operation.1", [238, "forecast.periop.replacement"]],
      ["service-operation.3", [253, "fors.staff.periop_nurse.7"]],
      ["service-operation.6", [257, "fors.staff.periop_nurse.8"]],
      ["service-operation.7", [262, "fors.staff.periop_nurse.5"]],
      ["service-operation.9", [352, "fors.staff.periop_nurse.6"]],
      ["service-operation.8", [359, "fors.staff.periop_nurse.3"]],
    ],
    mriPayment: [[225, 240]],
    receiptSha256: "92425aad3c0c930b1505d4d8a15640366ff8618cf7926116705e8581c166b3b9",
    closingCashCents: 6_138_000,
  },
} as const;

// The historical four-OR peaks are absolute upper bounds for every eight-OR tick.
const releaseFourPeak = { routes: 2_907, rankedOrAlternatives: 576 } as const;

it.each([4, 8] as const)("%i ORs retain the accepted forecast, FIFO dispatch and billing through edits and reopen", count => {
  expect(trace(count).behavior).toEqual(accepted[count]);
});

it("builds no full route graphs during measured ticks in either clinic", () => {
  for (const count of [4, 8] as const) {
    expect(trace(count).work.filter(row => row.graphBuilds), count + " ORs").toEqual([]);
  }
});

it("keeps every eight-OR forecast tick within the release four-OR work ceilings", () => {
  const eight = trace(8).work;
  for (const metric of ["routes", "rankedOrAlternatives"] as const) {
    const peak = Math.max(...eight.map(row => row[metric]));
    expect.soft(peak, metric + " at eight ORs").toBeLessThanOrEqual(releaseFourPeak[metric]);
  }
});

it("keeps eight-OR forecast work within 25% of the matched four-OR clinic", () => {
  const four = trace(4).work;
  const eight = trace(8).work;
  for (const metric of ["routes", "rankedOrAlternatives"] as const) {
    const baseline = four.reduce((sum, row) => sum + row[metric], 0);
    const expanded = eight.reduce((sum, row) => sum + row[metric], 0);
    expect.soft(expanded, metric + ": " + expanded + " at eight versus " + baseline + " at four")
      .toBeLessThanOrEqual(Math.floor(baseline * 1.25));
  }
});
