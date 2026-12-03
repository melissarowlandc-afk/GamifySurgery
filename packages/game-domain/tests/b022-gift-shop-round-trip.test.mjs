import { beforeAll, describe, expect, it } from "vitest";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint,
  deserializeGameState, gameReducer, importGameEvidence, serializeGameState,
} from "../src/index.ts";
import { createGiftShopVisitClinic, giftShopEdits, giftShopId } from "./b022-gift-shop.fixture.ts";

function expectValidJourneys(state) {
  expect(state.retailOperations.map(visit => visit.status)).toEqual(["completed", "completed", "leaving"]);
  for (const visit of state.retailOperations) {
    expect(visit.path[visit.pathIndex], `cursor for ${visit.id}`).toEqual(visit.location);
    if (visit.status === "leaving") expect(visit.path.length - visit.pathIndex).toBeGreaterThan(1);
  }
}

function unaffectedState(state, operationId) {
  const { [operationId]: receipt, ...operationReceipts } = state.operationReceipts;
  return {
    ...state,
    operationReceipts,
    events: state.events.filter(event => !event.id.endsWith(`.${operationId}`)),
    rooms: state.rooms.map(room => {
      if (room.id !== giftShopId) return room;
      const { x, y, orientation, doorSide, ...facts } = room;
      return facts;
    }),
    doors: state.doors.map(door => {
      if (door.roomId !== giftShopId) return door;
      const { side, offset, ...facts } = door;
      return facts;
    }),
    retailOperations: state.retailOperations.map(visit => {
      if (visit.status !== "completed" || visit.outletRoomInstanceId !== giftShopId) return visit;
      const { location, returnLocation, path, pathIndex, ...facts } = visit;
      return facts;
    }),
  };
}

function expectExactRoundTrip(state) {
  const bytes = serializeGameState(state);
  const reopened = deserializeGameState(bytes);
  expect(serializeGameState(reopened) === bytes, "reopened device save must be byte-exact").toBe(true);
  expectValidJourneys(reopened);
  const leaving = reopened.retailOperations.find(visit => visit.status === "leaving");
  const running = gameReducer(reopened, { type: "SET_PAUSED", operationId: "b022.check.play", paused: false });
  const advanced = gameReducer(running, { type: "ADVANCE_TICK", operationId: "b022.check.tick", advancedAtRealMs: 0 });
  expect(advanced.retailOperations.find(visit => visit.id === leaving.id).pathIndex).toBeGreaterThan(leaving.pathIndex);
}

describe("B-022 Gift Shop saves after build edits", () => {
  let control;
  beforeAll(() => {
    control = createGiftShopVisitClinic();
    expectValidJourneys(control);
    expectExactRoundTrip(control);
  });

  for (const { command, geometry } of giftShopEdits) {
    it(`${command.type} reopens with valid shopper cursors and exact saved progress`, () => {
      const edited = gameReducer(control, command);
      expect(edited.operationReceipts[command.operationId]?.status).toBe("applied");
      expect(edited.rooms.find(room => room.id === giftShopId)).toMatchObject(geometry);
      expect(JSON.stringify(unaffectedState(edited, command.operationId)) ===
        JSON.stringify(unaffectedState(control, command.operationId)), "non-geometric campaign state must be byte-exact").toBe(true);
      const completed = state => state.retailOperations.filter(visit => visit.status === "completed");
      for (const [index, visit] of completed(edited).entries()) {
        expect(visit.path.length).toBeLessThanOrEqual(completed(control)[index].path.length);
      }
      expectExactRoundTrip(edited);
    });

    it(`Undo of ${command.type} restores the exact readable pre-edit save`, () => {
      const edit = applyGameEvidenceCommand(createGameEvidenceCheckpoint(control), command);
      expect(edit.state.operationReceipts[command.operationId]?.status).toBe("applied");
      expect(edit.state.rooms.find(room => room.id === giftShopId)).toMatchObject(geometry);
      const undo = applyGameEvidenceBuildUndo(edit.checkpoint, control, `${command.operationId}.undo`);
      expect(serializeGameState(undo.state) === serializeGameState(control), "Undo must restore the original save bytes").toBe(true);
      expect(importGameEvidence(undo.checkpoint.snapshot, undo.checkpoint.evidence)).toEqual(undo.state);
      expectExactRoundTrip(undo.state);
    });
  }
});
