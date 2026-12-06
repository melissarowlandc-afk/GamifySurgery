import { expect, test, type Page } from "@playwright/test";
import { serializeGameState, type PlacedRoom } from "@gamify-surgery/game-domain";
import stillRegistry from "../../apps/player/src/art/characterStillRegistry.generated.json";
import { resolveApprovedRoomActorSupports } from "../../apps/player/src/facility/approvedRoomPresentation";
import { alignCharacterStillSeatToWorld } from "../../apps/player/src/facility/characterPresentation";
import { roomAt } from "../../packages/game-domain/tests/fixtures/b019-in-use-remodel";
import {
  collectionClinic, collectionOperation, collectionRoomId, collectionTarget, collectorId, turnedContact,
} from "../../packages/game-domain/tests/fixtures/b019b-in-use-rotate";
import { beginBlueprint, enterBuild, leaveBuild, openRemodelClinic, placeMove, type Layout } from "./remodel-loading-helpers";
import { readDurableLocalState } from "./ui-density-helpers";

test.setTimeout(180_000);
test.beforeEach(({}, info) => test.skip(!["desktop-chrome", "phone-chrome"].includes(info.project.name),
  "Run on the desktop and native phone projects."));

interface ActorProof {
  atlasId?: string;
  displayHeight?: number;
  groundX: number;
  groundY: number;
  visible: boolean;
  supportId?: string;
  supportRoomInstanceId?: string;
  pose?: string;
  direction?: string;
  flipX?: boolean;
}

interface SceneProof {
  worldLayout: { originX: number; originY: number; tileSize: number };
  bridge: { viewModel: { placement?: { movingRoomId?: string; orientation?: number } } };
  children: { list: Array<{ visible: boolean; getData?(key: string): string; getByName?(name: string): { visible: boolean } }> };
}

interface FacilityProofHost extends HTMLElement {
  __facilityGaitSnapshot?: () => Record<string, ActorProof>;
  __facilityGame?: { scene: { getScene(key: string): SceneProof } };
}

async function poses(page: Page, keys: string[]) {
  return page.getByTestId("facility-canvas").evaluate((host, keys) => {
    const proof = host as FacilityProofHost;
    const scene = proof.__facilityGame?.scene.getScene("facility-scene");
    const painted = proof.__facilityGaitSnapshot?.();
    if (!scene || !painted) return [];
    const { originX, originY, tileSize } = scene.worldLayout;
    return keys.flatMap(key => {
      const actor = painted[key];
      if (!actor?.visible) return [];
      const count = scene.children.list.filter(node =>
        node.visible && node.getData?.("character-key") === key && node.getByName?.("actor")?.visible).length;
      return [{ key, count, tileSize, atlasId: actor.atlasId, displayHeight: actor.displayHeight,
        x: (actor.groundX - originX) / tileSize, y: (actor.groundY - originY) / tileSize,
        supportId: actor.supportId, roomId: actor.supportRoomInstanceId, pose: actor.pose, direction: actor.direction, flipX: actor.flipX }];
    });
  }, keys);
}

function seatedStill(atlasId: string | undefined) {
  const [kind, stillId, hash] = atlasId?.split(":") ?? [];
  if (kind !== "character-still" || !stillId || !hash) return undefined;
  const entry = stillRegistry.characters.find(character => character.id === stillId);
  return entry && Object.values(entry.poses.sit).find(asset => asset.sha256.slice(0, 12) === hash);
}

async function expectContacts(page: Page, keys: string[], room: PlacedRoom, label: string) {
  const supportIds = ["chair:patient", "stool:clinician"];
  const supports = resolveApprovedRoomActorSupports(room.roomDefinitionId, room.orientation);
  const contacts = supportIds.map(id => supports.find(support => support.id === id)!.seat);
  await expect.poll(async () => {
    const rows = await poses(page, keys);
    return rows.map(({ count, x, y, tileSize, atlasId, displayHeight, supportId, roomId, pose }, index) => {
      const contact = contacts[index]!;
      const still = seatedStill(atlasId), seatContactY = still?.anchors.seatContactY;
      let onContact = false;
      if (still && seatContactY !== undefined && displayHeight !== undefined && displayHeight > 0) {
        // The snapshot reads the rounded bitmap floor point. Register the
        // frame's seated contact against the furniture's authored cushion.
        const floorY = alignCharacterStillSeatToWorld(room.y + contact.y,
          still.anchors.floorY, seatContactY, displayHeight / tileSize, still.height);
        onContact = Math.hypot(x - (room.x + contact.x), y - floorY) <= 1 / tileSize;
      }
      return { count, supportId, roomId, pose, onContact };
    });
  }, { message: label }).toEqual(supportIds.map(supportId => ({
    count: 1, supportId, roomId: room.id, pose: "seated", onContact: true,
  })));
  return poses(page, keys);
}

async function rotateAndApply(page: Page, layout: Layout, opening: string) {
  await beginBlueprint(page, layout);
  const blueprint = page.getByRole("region", { name: "Blueprint remodel", exact: true });
  await blueprint.getByRole("combobox", { name: "Room to remodel", exact: true }).selectOption(collectionRoomId);
  const rotate = page.getByRole("button", { name: /\bRotate\b/ });
  await expect(rotate).toBeEnabled();
  await rotate.click();
  await expect.poll(() => page.getByTestId("facility-canvas").evaluate(host => {
    const scene = (host as FacilityProofHost).__facilityGame?.scene.getScene("facility-scene");
    return scene?.bridge.viewModel.placement?.orientation;
  }), { message: "An in-use Phlebotomy Station offers its approved 270-degree view" }).toBe(collectionTarget.orientation);
  await placeMove(page, layout, collectionTarget, true, collectionRoomId);
  await expect(blueprint.getByRole("listitem")).toHaveCount(1);
  expect(serializeGameState(await readDurableLocalState(page)) === opening, "The draft does not change the saved clinic").toBe(true);
  const apply = blueprint.getByRole("button", { name: "Apply remodel", exact: true });
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect.poll(async () => roomAt(await readDurableLocalState(page), collectionRoomId)).toMatchObject(collectionTarget);
}

test("B-019 rotates a live collection with both contacts visible before Done and Undo", async ({ page }, info) => {
  const layout: Layout = info.project.name === "phone-chrome" ? "phone" : "desktop";
  await openRemodelClinic(page, layout, collectionClinic());
  const play = page.getByRole("button", { name: "Resume facility time", exact: true });
  if (await play.isVisible()) await play.click();
  await expect(page.getByRole("button", { name: "Pause facility time", exact: true })).toBeVisible();
  await enterBuild(page, layout);
  const before = await readDurableLocalState(page), work = collectionOperation(before);
  expect(work.status).toBe("in_service");
  expect(work.reservedEmployeeIds).toEqual([collectorId]);
  const room = roomAt(before, collectionRoomId), opening = serializeGameState(before);
  const keys = [`character:service-visitor:${work.actorId}`, `character:staff:${collectorId}`];
  const original = await expectContacts(page, keys, room, "Two pre-painted collection contacts");

  await rotateAndApply(page, layout, opening);
  const rotated = await readDurableLocalState(page), target = roomAt(rotated, collectionRoomId);
  expect(rotated).toMatchObject({ paused: true, facilityTick: before.facilityTick, cashCents: before.cashCents });
  expect(collectionOperation(rotated)).toMatchObject({ id: work.id, status: work.status,
    phaseEndsAtFacilityTick: work.phaseEndsAtFacilityTick, location: turnedContact(work.location!, room, target),
    reservedRoomInstanceIds: work.reservedRoomInstanceIds, reservedEmployeeIds: work.reservedEmployeeIds });
  expect(rotated.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
  const carried = await expectContacts(page, keys, target, "The real Phaser chair and stool rotate before Done");
  expect(carried[0]?.direction).toBe("side");
  expect(carried[0]?.direction).not.toBe(original[0]?.direction);

  await page.getByRole("button", { name: /^Undo(?:$|:| \()/ }).click();
  await expect.poll(async () => serializeGameState(await readDurableLocalState(page)) === opening,
    { message: "Undo restores the exact clinic and active collection, before Done" }).toBe(true);
  const restored = await expectContacts(page, keys, room, "Undo restores the original visible contacts");
  expect(restored.map(({ direction, flipX }) => ({ direction, flipX })))
    .toEqual(original.map(({ direction, flipX }) => ({ direction, flipX })));

  await rotateAndApply(page, layout, opening);
  await leaveBuild(page, layout);
  await expect.poll(async () => (await readDurableLocalState(page)).paused).toBe(false);
});
