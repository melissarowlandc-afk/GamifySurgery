import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createLevelFiveStateQaContext } from "../../../tests/fixtures/level-five-state";
import { LevelFiveIntegrationJourney, runLevelFiveIntegrationJourney } from "../../../tests/fixtures/level-five-integration";
import { serializeGameState, type GameState } from "../src";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const learningBytes = ({ learningHistories, reviewIntents }: GameState) =>
  JSON.stringify({ learningHistories, reviewIntents });

it("control: approved Level 5 binding and its nine native checkpoints stay frozen", () => {
  const results = readFileSync(new URL("../../../tools/qa/level-five-integration-results-20261012.json", import.meta.url));
  const checkpoints = readFileSync(new URL("../../../tests/fixtures/level-five-integration-checkpoints-20261012.json", import.meta.url));
  expect(digest(results)).toBe("f23c722c0b6d88fbab3a13ee72dc0213c8aecdb08c3d4881a620ee8f8d679173");
  const { inputHistory, ...native } = JSON.parse(results.toString("utf8"));
  expect(inputHistory).toHaveLength(41);
  expect(digest(JSON.stringify(native, null, 2) + "\n")).toBe("b09eb5d4e7207989daaa7d8a07551963f639ced18b1f5f29de3100d23998ec7b");
  expect(digest(checkpoints)).toBe("411eeba62a57c25e21b914b5c4874f5b6aeb16bb35659eee48cdc57038f0db9d");
  expect(native).toMatchObject({ commandsReconciled: 35208, closingCashCents: 4700537 });
  expect(Object.keys(JSON.parse(checkpoints.toString("utf8")))).toHaveLength(9);
});

it("control: native Level 5 CHECK, commands, save bytes and FSRS with manual pay reviews", () => {
  const stream = createHash("sha256");
  const apply = LevelFiveIntegrationJourney.prototype.apply;
  const observe = vi.spyOn(LevelFiveIntegrationJourney.prototype, "apply").mockImplementation(function (
    this: LevelFiveIntegrationJourney, command,
  ) {
    stream.update(JSON.stringify({ ...command, operationId: `m9.journey.${this.sequence}` }) + "\n");
    return apply.call(this, command);
  });
  let journey: LevelFiveIntegrationJourney;
  try {
    journey = runLevelFiveIntegrationJourney(createLevelFiveStateQaContext());
  } finally {
    observe.mockRestore();
  }
  const state = journey.state;
  const live = Object.values(state.encounters);
  const retired = state.retiredEncounterSummary!;
  expect({
    tick: state.facilityTick, commands: journey.commands, closingCashCents: state.cashCents,
    completions: retired.completedCount + live.filter(e => e.resolutionReason === "completed").length,
    walkouts: retired.retiredCount - retired.completedCount + live.filter(e => e.resolutionReason === "walkout").length,
    reports: journey.reports.length,
  }).toEqual({ tick: 32995, commands: 35208, closingCashCents: 4700537, completions: 549, walkouts: 0, reports: 3 });
  expect(stream.digest("hex")).toBe("5f125226014bb2559677d86ce91f6907f840faf65b4cffe8c0d7386a4129ec7a");
  expect(journey.reports.map(report => [report.rawTotalScore, report.qualifyingScoredPatientCount])).toEqual([
    [61.95887529747691, 49], [66.38770179848999, 49], [42.61081535177803, 49],
  ]);
  const captured = readFileSync(new URL("../../../tests/fixtures/level-five-integration-checkpoints-20261012.json", import.meta.url));
  expect(digest(captured)).toBe("411eeba62a57c25e21b914b5c4874f5b6aeb16bb35659eee48cdc57038f0db9d");
  const checkpoints = JSON.parse(captured.toString("utf8")) as Record<string, GameState>;
  journey.checkpoint("integration-lower-repeat");
  expect(Object.keys(journey.checkpoints)).toEqual(Object.keys(checkpoints));
  for (const [id, checkpoint] of Object.entries(journey.checkpoints)) {
    expect(digest(serializeGameState(checkpoint)), id).toBe(digest(JSON.stringify(checkpoints[id])));
    expect(digest(learningBytes(checkpoint)), id).toBe(digest(learningBytes(checkpoints[id]!)));
  }
  const save = serializeGameState(state);
  expect({ bytes: Buffer.byteLength(save), sha256: digest(save), fsrsSha256: digest(learningBytes(state)) })
    .toEqual({
      bytes: 1462306,
      sha256: "d86cec81e2b7030303c5be20b8d79c65e3ffe7c7c3deec3910024421988ee5ed",
      fsrsSha256: "8fa9c155bd2b955166d2f6fef2742c7d276a8d4c3a8ee3a201d229cb0ec85f34",
    });
}, 720_000);
