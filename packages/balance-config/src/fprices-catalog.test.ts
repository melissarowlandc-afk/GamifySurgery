/// <reference types="node" />
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { EMPLOYEE_TRAINING_ROLES, getEmployeeTrainingCost } from "./employee-training";
import { LEVEL_FIVE_ROOM_DEFINITIONS } from "./level-five-rooms";
import { PROTOTYPE_BALANCE_RELEASE } from "./prototype-balance";
import { getRoomUpgradeCost } from "./room-upgrades";

// Release 66 (cefc12be). Each digest covers the sorted [definition ID, old price]
// pairs for one destination level. Dividing the live price by the approved
// multiplier must reproduce every original pair, including unchanged low tiers.
const tiers = [
  {
    level: 2, multiplier: 1,
    rooms: "71d092e976cc45c00ea17ef8339f5332c9cb1d1bb23365e7d2675c95cc497071",
    staff: "dd02acd4bc3d8996e87c8875727b94e987b8cbb783bb91fde9cfa16bbddb0c38",
  },
  {
    level: 3, multiplier: 1,
    rooms: "1a36422782e5a6b18c8d4d10a33c414a12e79133214e813859b4a3fbac3bb789",
    staff: "f8521dac9967931e630b1a203d2d8cdba0cf57af671498457c84696d6e404f2a",
  },
  {
    level: 4, multiplier: 3,
    rooms: "e8eab1f7a0e523d343548be0741b71648f40817009ebe54e437eba66c4e14acc",
    staff: "41adfcff3ac8e647accd90dccca1be9197cfd7f6a5e2d17584ae19098add884c",
  },
  {
    level: 5, multiplier: 5,
    rooms: "86ff13499fecdc193b80a6f677214a2b4f242cbc86bb82c5917e04052209703c",
    staff: "f0a974dcaf2ce0e58086d62b8436fd873a4ac3a4821e438baeb7eaf8c35a4c61",
  },
] as const;

const pricedRooms = PROTOTYPE_BALANCE_RELEASE.facility.roomDefinitions.filter(room => room.upgradeCosts.length);

function fingerprint(prices: [string, number][]): string {
  return createHash("sha256").update(JSON.stringify(prices.sort())).digest("hex");
}

it.each(tiers)("prices every room's $level-star upgrade at $multiplier× the release 66 price", ({ level, multiplier, rooms }) => {
  expect(fingerprint(pricedRooms.map(room => [room.id, room.upgradeCosts[level - 2]! / multiplier])))
    .toBe(rooms);
  for (const room of pricedRooms.filter(room => room.buildable)) {
    expect(getRoomUpgradeCost(room.id, level), room.id).toBe(room.upgradeCosts[level - 2]);
  }
  for (const room of LEVEL_FIVE_ROOM_DEFINITIONS) {
    expect(room.upgradeCosts[level - 2], room.id)
      .toBe(pricedRooms.find(definition => definition.id === room.id)?.upgradeCosts[level - 2]);
  }
});

it.each(tiers)("prices every trainable role's level $level at $multiplier× the release 66 price", ({ level, multiplier, staff }) => {
  const prices = EMPLOYEE_TRAINING_ROLES.map((role): [string, number] => {
    const price = getEmployeeTrainingCost(role.staffRoleDefinitionId, level);
    expect(price, role.staffRoleDefinitionId).toBe(role.levelPrices[level - 2]);
    return [role.staffRoleDefinitionId, price! / multiplier];
  });
  expect(fingerprint(prices)).toBe(staff);
});
