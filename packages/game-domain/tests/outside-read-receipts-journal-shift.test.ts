import { expect, it } from "vitest";
import { shouldReplaceOutsideReadReceipts } from "../src/game-evidence";

const buckets = (length = 64): [number, number, number][] =>
  Array.from({ length }, (_, minute) => [minute, 1, 100]);

it("keeps positional writes when either array is empty", () => {
  expect(shouldReplaceOutsideReadReceipts([], [])).toBe(false);
  expect(shouldReplaceOutsideReadReceipts([], buckets())).toBe(false);
  expect(shouldReplaceOutsideReadReceipts(buckets(), [])).toBe(false);
});

it("keeps a one-bucket turnover positional", () => {
  expect(shouldReplaceOutsideReadReceipts([[0, 1, 100]], [[1, 1, 100]])).toBe(false);
});

it("keeps a pure tail append positional", () => {
  expect(shouldReplaceOutsideReadReceipts(buckets(), buckets(65))).toBe(false);
});

it("replaces a large window after front expiry without an append", () => {
  const before = buckets();
  expect(shouldReplaceOutsideReadReceipts(before, before.slice(1))).toBe(true);
});

it("replaces a large window after front expiry and tail append", () => {
  const before = buckets();
  expect(shouldReplaceOutsideReadReceipts(before, buckets(65).slice(1))).toBe(true);
});

it("keeps changed count and cents at the same interior minute positional", () => {
  const after = buckets();
  after[32] = [32, 2, 200];
  expect(shouldReplaceOutsideReadReceipts(buckets(), after)).toBe(false);
});

it("keeps a tail-only length shrink positional", () => {
  expect(shouldReplaceOutsideReadReceipts(buckets(), buckets(50))).toBe(false);
});

it("counts differing positions even when minute values repeat", () => {
  const before = buckets().map(([, count, cents], index) => [Math.floor(index / 16), count, cents]);
  expect(shouldReplaceOutsideReadReceipts(before, [...before.slice(1), [4, 1, 100]])).toBe(false);
  expect(shouldReplaceOutsideReadReceipts(before, before.slice(16))).toBe(true);
});

it("detects a large shift after a short aligned prefix", () => {
  const before = buckets();
  expect(shouldReplaceOutsideReadReceipts(before, [...before.slice(0, 4), ...before.slice(5)])).toBe(true);
});
