import { expect, it, vi } from "vitest";
import * as domain from "@gamify-surgery/game-domain";
import { OperationalEngineProcessor } from "./operationalEngineProcessor";
import { OperationalEvidenceMirror } from "./operationalEvidenceMirror";
import { freezeOperationalValue } from "./operationalFreeze";
import { applyOperationalStatePatch } from "./operationalStatePatch";

it("reconstructs immutable prefixes from visible state and ordered facts across Build Undo and compaction", () => {
  const state = domain.createInitialGameState();
  state.paused = true;
  const sourceState = JSON.parse(JSON.stringify({ ...state, paused: false })) as domain.EvidenceObject;
  const opening = domain.createGameEvidenceCheckpoint(state, { sourceState });
  const seed = OperationalEvidenceMirror.create(opening);
  const built = domain.applyGameEvidenceCommand(opening, { type: "PLACE_ROOM", roomDefinitionId: "room.hallway",
    roomId: "recovery.build", operationId: "recovery.build", x: 34, y: 27 });
  const undone = domain.applyGameEvidenceBuildUndo(built.checkpoint, state, "recovery.undo");
  const deltaOnlyRecords = (before: domain.GameEvidenceCheckpoint, after: domain.GameEvidenceCheckpoint): domain.GameEvidenceDelta => {
    const delta = domain.gameEvidenceDelta(before, after);
    return { ...delta, get patches(): never { throw Error("Recovery must not retain or use journal patches"); } };
  };
  const materialize = vi.spyOn(domain, "gameEvidenceSnapshotPatches");
  try {
    const afterBuild = seed.advanceFromState(freezeOperationalValue(structuredClone(built.state)), deltaOnlyRecords(opening, built.checkpoint));
    const afterUndo = afterBuild.advanceFromState(freezeOperationalValue(structuredClone(undone.state)), deltaOnlyRecords(built.checkpoint, undone.checkpoint));
    expect(afterBuild.checkpoint.snapshot.head.sequence).toBe(1);
    expect(afterUndo.checkpoint.snapshot.head.sequence).toBe(2);
    expect(materialize).not.toHaveBeenCalled();

    expect(JSON.stringify(afterUndo.checkpoint)).toBe(JSON.stringify(undone.checkpoint));
    expect(JSON.stringify(afterBuild.checkpoint)).toBe(JSON.stringify(built.checkpoint));
    expect(JSON.stringify(seed.checkpoint)).toBe(JSON.stringify(opening));
    expect(afterUndo.checkpoint.snapshot.patches).toBe(afterUndo.checkpoint.snapshot.patches);
    expect(materialize).toHaveBeenCalledTimes(2);

    const compacted = domain.createGameEvidenceCheckpoint(undone.state);
    const reset = OperationalEvidenceMirror.create(compacted);
    expect(() => reset.advanceFromState(undone.state, deltaOnlyRecords(built.checkpoint, undone.checkpoint))).toThrow("Recovery mirror prefix mismatch");
    const resumed = domain.applyGameEvidenceCommand(compacted, { type: "SET_PAUSED", paused: false, operationId: "recovery.resume" });
    const afterReset = reset.advanceFromState(freezeOperationalValue(structuredClone(resumed.state)), deltaOnlyRecords(compacted, resumed.checkpoint));
    expect(JSON.stringify(afterReset.checkpoint)).toBe(JSON.stringify(resumed.checkpoint));
    expect(afterReset.checkpoint.evidence.baseline.source).toBe(reset.checkpoint.evidence.baseline.source);
  } finally {
    materialize.mockRestore();
  }
});

it("keeps explicit processor inspection exact and omits the recovery diff from a native clone", () => {
  const state = domain.createInitialGameState();
  const checkpoint = domain.createGameEvidenceCheckpoint(state);
  const engine = new OperationalEngineProcessor();
  expect(engine.handle({ kind: "initialize", id: 1, checkpoint, visibleState: state, atRealMs: 0 }).kind).toBe("initialized");
  const command = { type: "SET_SIMULATION_SPEED", speed: 4, operationId: "recovery.transport" } as const;
  const reply = engine.handle({ kind: "command", id: 2, expectedVersion: 0, command });
  if (reply.kind !== "applied" || reply.replayed) throw Error("Expected an applied command");
  expect(Object.keys(reply)).not.toContain("snapshotPatch");
  expect(structuredClone(reply).snapshotPatch).toBeUndefined();
  expect(JSON.stringify(applyOperationalStatePatch(checkpoint.snapshot, reply.snapshotPatch)))
    .toBe(JSON.stringify(domain.applyGameEvidenceCommand(checkpoint, command).checkpoint.snapshot));
});
