import { getApprovedRoomNavigation } from "./approved-room-layouts";
import { getRoomDefinitionUpgradeCosts } from "./room-upgrades";

/** Editorial prestige-room construction/upkeep and implemented retail access. */
const rooms = [
  ["room.founder_office", "Founder's Office", 3, 3, 1580, 1],
  ["room.executive_office", "Executive Office", 3, 2, 2640, 1],
  ["room.gift_shop", "Gift Shop", 3, 3, 1060, 2],
  ["room.indoor_garden", "Indoor Garden", 4, 4, 1060, 4],
  ["room.staff_gym", "Staff Gym", 4, 4, 1320, 1],
] as const;
export const LEVEL_FIVE_ROOM_DEFINITIONS = rooms.map(([id, displayName, width, height, constructionCost, maximumInstances]) => ({
  id, displayName, kind: "room", unlockFacilityLevel: 5,
  width, height, defaultDoorSide: "south", constructionCost,
  upkeepPerExpenseInterval: 1, satisfactionOnBuild: 0, workloadLimitContribution: 0, maximumInstances,
  maximumUpgradeLevel: 5, upgradeCosts: getRoomDefinitionUpgradeCosts(id), upkeepPerUpgradeLevel: 0,
  workloadLimitContributionPerUpgradeLevel: 0, serviceDurationReductionPercentPerUpgradeLevel: 0,
  requiredRoomDefinitionIds: ["room.front_desk"], capabilityIds: id === "room.gift_shop" ? ["capability.gift_shop"] : [], navigation: getApprovedRoomNavigation(id),
}));
