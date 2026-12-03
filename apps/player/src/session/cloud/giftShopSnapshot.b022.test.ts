import { beforeAll, describe, expect, it } from "vitest";
import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint, type GameState,
} from "@gamify-surgery/game-domain";
import {
  createGiftShopVisitClinic, createLegacyBrokenGiftShopSave, giftShopEdits,
} from "../../../../../packages/game-domain/tests/b022-gift-shop.fixture";
import type { CloudCampaignMetadata } from "./codec";
import { decompressCloudText } from "./codecCompression";
import { encodeCloudSnapshot, loadCloudSnapshot } from "./snapshotCodec";

async function expectExactFormatThreeOpen(state: GameState) {
  const campaign: CloudCampaignMetadata = {
    campaignId: state.campaignId, name: "B-022 Synthetic Clinic", status: "resumable",
    createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: 123_000,
    tutorial: { guidance: null, introDismissed: true, dailyRoutineTipAcknowledgments: [], dailyRoutinePause: false },
  };
  const lineage = { branchId: "b022.synthetic", sequence: 1, parents: [] };
  const encoded = await encodeCloudSnapshot({ state, campaign, lineage });
  expect(JSON.parse(await decompressCloudText(encoded.snapshot)).cloudFormatVersion).toBe(3);
  const opened = await loadCloudSnapshot({ snapshot: encoded.snapshot, revision: "1", expectedRevision: "1",
    expectedCampaignId: state.campaignId, lineage });
  expect(opened.campaign).toEqual(campaign);
  expect(opened.state).toEqual(state);
  const reencoded = await encodeCloudSnapshot({ state: opened.state, campaign: opened.campaign, lineage });
  expect(reencoded.snapshot.uncompressedSha256).toBe(encoded.snapshot.uncompressedSha256);
  expect(reencoded.snapshot.uncompressedBytes).toBe(encoded.snapshot.uncompressedBytes);
}

describe("B-022 account format-3 compatibility", () => {
  let control: GameState;
  beforeAll(() => { control = createGiftShopVisitClinic(); });

  it("opens the unedited clinic unchanged", async () => {
    await expectExactFormatThreeOpen(control);
  });

  it("opens the legacy completed-cursor mismatch unchanged", async () => {
    await expectExactFormatThreeOpen(createLegacyBrokenGiftShopSave(control));
  });

  for (const { command } of giftShopEdits) {
    it(`opens ${command.type} and its Undo unchanged`, async () => {
      const edit = applyGameEvidenceCommand(createGameEvidenceCheckpoint(control), command);
      expect(edit.state.operationReceipts[command.operationId]?.status).toBe("applied");
      await expectExactFormatThreeOpen(edit.state);
      const undo = applyGameEvidenceBuildUndo(edit.checkpoint, control, `${command.operationId}.undo`);
      await expectExactFormatThreeOpen(undo.state);
    });
  }
});
