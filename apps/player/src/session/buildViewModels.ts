import { getCurrentRoomUpgradeDefinition } from "@gamify-surgery/balance-config";
import {
  getNextRoomUpgradeCost, getRoomDefinition, getRoomResaleValue, getRoomSalePreview,
  getRotatedFootprint, PROTOTYPE_DOMAIN_CONTEXT, withFacilityNavigationScope,
  type GameState, type PlacedRoom, type RoomOrientation,
} from "@gamify-surgery/game-domain";
import type { FacilityPlacementView } from "../facility/types";
import { getRoomAccessWarning } from "../ui/roomAccessFeedback";
import type { SelectedRoomBuildView } from "../ui/types";
import { describeRoomUpgradeBenefit } from "./buildModePresentation";
import type { PrototypePlayerView } from "./viewModels";

export function roomUpgradeable(roomDefinitionId: string): boolean {
  const definition = getRoomDefinition(roomDefinitionId);
  return Boolean(definition?.buildable && definition.maximumUpgradeLevel > 1 &&
    getCurrentRoomUpgradeDefinition(roomDefinitionId)?.upgradeCosts.length);
}

export function roomUpgradeBenefit(room: PlacedRoom) {
  const definition = getRoomDefinition(room.roomDefinitionId);
  return definition && (roomUpgradeable(room.roomDefinitionId) || definition.unlockFacilityLevel === 5)
    ? describeRoomUpgradeBenefit({
        roomDefinitionId: room.roomDefinitionId,
        upgradeLevel: room.upgradeLevel,
        maxUpgradeLevel: definition.maximumUpgradeLevel,
        upkeepPerLevel: definition.upkeepPerUpgradeLevel,
        ...(definition.unlockFacilityLevel === 5 ? { previewOnly: true } : {}),
      })
    : undefined;
}

function placementView(definitionId: string | null, orientation: RoomOrientation): FacilityPlacementView | null {
  const definition = definitionId && getRoomDefinition(definitionId);
  if (!definition) return null;
  const { width, height } = getRotatedFootprint(definition, orientation);
  return { definitionId: definition.id, displayName: definition.displayName, width, height,
    kind: definition.kind, orientation, doorSide: null };
}

function selectedRoomView(state: GameState, view: PrototypePlayerView, room: PlacedRoom,
  buildMode: boolean, accessProblem: boolean): SelectedRoomBuildView | null {
  const definition = getRoomDefinition(room.roomDefinitionId);
  if (!definition) return null;
  const upgradeCost = definition.buildable ? getNextRoomUpgradeCost(state, room.id) : null;
  const resaleValue = getRoomResaleValue(state, room.id);
  const protectedRoom = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility.protectedRoomDefinitionIds.includes(room.roomDefinitionId);
  const upgradeable = roomUpgradeable(room.roomDefinitionId);
  const benefit = roomUpgradeBenefit(room);
  return {
    id: room.id,
    roomDefinitionId: room.roomDefinitionId,
    displayName: view.facility.rooms.find(candidate => candidate.instanceId === room.id)?.buildLabel ?? definition.displayName,
    upgradeLevel: room.upgradeLevel,
    maxUpgradeLevel: upgradeable || definition.unlockFacilityLevel === 5 ? definition.maximumUpgradeLevel : 1,
    upgradeable,
    ...(benefit ? { benefit } : {}),
    canMove: !protectedRoom,
    accessProblem,
    ...(buildMode ? { accessWarning: getRoomAccessWarning(state, room.id) ?? undefined } : {}),
    nextUpgradeLevel: upgradeCost === null ? undefined : room.upgradeLevel + 1,
    upgradeCostLabel: upgradeCost === null ? undefined : `$${upgradeCost.toLocaleString()}`,
    upgradeImprovements: upgradeCost === null ? [] : [benefit?.perUpgradeLabel ?? "",
      ...(definition.upkeepPerUpgradeLevel > 0 ? [`Hourly upkeep +$${definition.upkeepPerUpgradeLevel}.`] : [])],
    resaleValueLabel: resaleValue === null ? undefined : `$${resaleValue.toLocaleString()} refund`,
    canUpgrade: upgradeCost !== null && state.cash >= upgradeCost,
    canSell: !protectedRoom,
    salePreview: getRoomSalePreview(state, room.id, PROTOTYPE_DOMAIN_CONTEXT) ?? undefined,
    blockedReason: !definition.buildable
      ? "Legacy space is retained for this saved campaign and cannot be upgraded."
      : protectedRoom
      ? "The Front Desk is the clinic's permanent entrance and cannot be sold."
      : upgradeCost !== null && state.cash < upgradeCost
      ? `Need $${(upgradeCost - state.cash).toLocaleString()} more to upgrade.`
      : undefined,
  };
}

/** Build and selection controls over a settled Play view. Most layouts can
 * use the existing room arrays, and a broken layout only decorates affected rows. */
export function applyBuildPresentation(state: GameState, view: PrototypePlayerView,
  selectedRoomDefinitionId: string | null, buildMode: boolean, selectedRoomInstanceId: string | null,
  orientation: RoomOrientation): PrototypePlayerView {
  if (!buildMode && selectedRoomDefinitionId === null && selectedRoomInstanceId === null) return view;
  const unreachable = buildMode && view.buildAccess.unreachableRoomIds.length
    ? new Set(view.buildAccess.unreachableRoomIds) : null;
  const selected = selectedRoomInstanceId ? state.rooms.find(room => room.id === selectedRoomInstanceId) : null;
  return {
    ...view,
    facility: { ...view.facility, buildMode, selectedRoomInstanceId,
      placement: placementView(selectedRoomDefinitionId, orientation),
      rooms: unreachable ? view.facility.rooms.map(room => unreachable.has(room.instanceId) ? { ...room, accessProblem: true } : room) : view.facility.rooms },
    roomOptions: selectedRoomDefinitionId ? view.roomOptions.map(room => room.id === selectedRoomDefinitionId ? { ...room, selected: true } : room) : view.roomOptions,
    ownedRooms: unreachable ? view.ownedRooms.map(room => unreachable.has(room.id) ? { ...room, accessProblem: true } : room) : view.ownedRooms,
    selectedRoomBuild: selected ? withFacilityNavigationScope(() => selectedRoomView(state, view, selected,
      buildMode, unreachable?.has(selected.id) ?? false)) : null,
  };
}
