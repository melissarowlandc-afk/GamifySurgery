import { expect, it } from "vitest";
import {
  deserializeGameState, getEncounterPatientLocation, planDiagnosticOrder, serializeGameState,
  type GameState,
} from "../src";
import { pending, timingFixture } from "./diagnostic-timing-fixtures";
import { advanceSharedSpace, PERIOP_ROOMS, sharedSpaceFixture } from "./periop-shared-working-space-fixture";
import { apply, roomAt, runUntil, translated } from "./fixtures/b019-in-use-remodel";

it("resumes the same offsite diagnostic return to the translated exam and delivers to its valid follow-up", () => {
  const { state, context, encounter } = timingFixture();
  const nextNode = { ...encounter.frozenCase.decisionNodes[0]!, id: "b019.test.follow-up" };
  encounter.frozenCase.decisionNodes = [...encounter.frozenCase.decisionNodes, nextNode];
  encounter.steps.push({ ...encounter.steps[0]!, nodeIndex: 1, decisionNodeId: nextNode.id, status: "locked", answer: null });
  encounter.steps[0]!.status = "result_pending";
  const origin = encounter.patientLocation!;
  const quote = planDiagnosticOrder(state, { orderId: "b019.current.return", encounterId: encounter.id,
    retainedExternalProtocol: { timingProfileId: "timing.test.mri", mode: "external_patient_visit" },
    patientOrigin: origin, patientReturnLocation: origin }, context);
  if (quote.kind !== "planned") throw new Error(quote.reason);
  encounter.lifecycle = "active_pending_result";
  encounter.pendingResult = { ...pending(quote.plan), operationId: quote.plan.orderId,
    durationTicks: quote.plan.careComplete.forecastAtTick, dueTick: quote.plan.careComplete.forecastAtTick };
  state.serviceAppointmentsEnabled = false;
  const returning = runUntil(state, value => value.encounters[encounter.id]?.pendingResult?.diagnosticTiming?.phases
    .some(phase => phase.kind === "patient_return" && phase.status === "active") === true,
  quote.plan.careComplete.forecastAtTick, context);
  expect(returning.encounters[encounter.id]!.patientMovement?.kind).toBe("returning_from_offsite_testing");
  const paused = apply(returning, { type: "SET_PAUSED", paused: true }, context);
  const room = roomAt(paused, encounter.assignedRoomInstanceId!);
  const moved = apply(paused, { type: "MOVE_ROOM", roomId: room.id, x: room.x, y: room.y + 1 }, context);
  const resumed = apply(moved, { type: "SET_PAUSED", paused: false }, context);
  const delivered = runUntil(resumed, value => value.encounters[encounter.id]!.pendingResult!.deliveredAtTick !== null, 160, context);
  expect(getEncounterPatientLocation(delivered, encounter.id)).toEqual({ x: origin.x, y: origin.y + 1 });
  expect(delivered.encounters[encounter.id]!.steps[1]).toMatchObject({ decisionNodeId: nextNode.id, status: "action_required" });
});

it("translates both occupied peri-op beds and nurse working points through save, Play and settlement", () => {
  const fixture = sharedSpaceFixture({ retained: true, midWalk: true, postOp: true });
  const nurses = (state: GameState) => state.employees.filter(worker => worker.facilityTask?.kind === "periop_attention" &&
    worker.facilityTask.workMinutesRemaining > 0);
  const walking = (worker: GameState["employees"][number]) => worker.pathIndex < worker.path.length - 1;
  let state = fixture.state;
  for (let minute = 0; minute < fixture.bound; minute++) {
    if (nurses(state).some(walking) && nurses(state).some(worker => !walking(worker))) break;
    state = advanceSharedSpace(state, `b019.contact.${minute}`);
  }
  expect(nurses(state).some(walking)).toBe(true);
  expect(nurses(state).some(worker => !walking(worker))).toBe(true);
  const before = state.paused ? state : apply(state, { type: "SET_PAUSED", paused: true });
  const [first, second] = PERIOP_ROOMS.map(id => roomAt(before, id));
  const swap = [[first!, second!], [second!, first!]] as const;
  const moved = apply(before, { type: "APPLY_REMODEL_PLAN", rooms: swap.map(([from, to]) =>
    ({ roomId: from.id, x: to.x, y: to.y, orientation: from.orientation })) });
  const reopened = deserializeGameState(serializeGameState(moved));
  for (const nurse of nurses(before)) {
    const original = before.serviceOperations.find(op => op.id === nurse.facilityTask!.targetId)!;
    const operation = reopened.serviceOperations.find(op => op.id === original.id)!;
    const [from, to] = swap.find(([room]) => room.id === original.periopBedReservation!.roomInstanceId)!;
    const task = original.periopNurseAttention!.tasks.find(task => task.employeeId === nurse.id)!;
    const point = translated(task.standingPoint!, from, to);
    expect(operation.periopNurseAttention!.tasks.find(row => row.employeeId === nurse.id)).toEqual({ ...task, standingPoint: point });
    expect(reopened.employees.find(worker => worker.id === nurse.id)!.path.at(-1)).toEqual(point);
  }
  const resumed = apply(reopened, { type: "SET_PAUSED", paused: false });
  const completed = runUntil(resumed, value => fixture.patientIds.every(id =>
    value.serviceOperations.find(op => op.id === id)?.status === "completed"), fixture.bound * 2);
  for (const id of fixture.patientIds) {
    expect(completed.serviceOperations.find(op => op.id === id)?.status).toBe("completed");
    expect(completed.serviceIncomeReceipts.filter(receipt => receipt.transactionKey.includes(id))).toHaveLength(1);
  }
});
