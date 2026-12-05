import { expect, it, vi } from "vitest";
import { advanceGuidanceTips, evaluateGuidanceTipCandidates, getAvailableEmployeeHomeRoom } from "../src";
import { tipsFixture } from "./guidance-tips-fixtures";

it("shares APP slot derivation with staffed progression and reads edited rooms on the next evaluation", () => {
  const { state, context, employee, addRoom } = tipsFixture();
  state.facilityLevel = 4;
  const exam = state.rooms.find(({ roomDefinitionId }) => roomDefinitionId === "room.examination")!;
  employee("staff.app", exam.id);
  const entries = vi.spyOn(Object, "fromEntries");
  const slotDerivations = () => entries.mock.calls.filter(([rows]) =>
    Array.isArray(rows) && rows.some(([key, value]) => key === exam.id && value === 1)).length;
  const offersCapacity = () => evaluateGuidanceTipCandidates(state, context).some(({ id }) => id === "tip.app.capacity");

  try {
    expect(offersCapacity()).toBe(true);
    expect(slotDerivations()).toBe(1);

    entries.mockClear();
    const { room: wound } = addRoom("room.wound_ostomy");
    expect(offersCapacity()).toBe(false);
    expect(slotDerivations()).toBe(1);
    expect(getAvailableEmployeeHomeRoom(state, "staff.app")).toBe(wound);
  } finally {
    entries.mockRestore();
  }
});

it("fingerprints setup doors and assignments in source order and keeps unassigned staff in the facility root", () => {
  const { state, context, employee } = tipsFixture();
  state.facilityLevel = 0;
  state.encounters = {};
  const tips = state.alertHumor.guidanceTips!;
  tips.introductoryCompletedAtTick = null;
  const first = state.rooms.find(({ roomDefinitionId }) => roomDefinitionId === "room.examination")!;
  const firstDoor = state.doors.find(({ roomId }) => roomId === first.id)!;
  const second = { ...first, id: "room.fixture.second-exam", y: first.y + 6 };
  const secondDoor = { ...firstDoor, id: "door.fixture.second-exam", roomId: second.id };
  state.rooms = [first, second];
  state.doors = [secondDoor, firstDoor];
  const secondStaff = employee("staff.app", second.id);
  const firstStaff = employee("staff.app", first.id);
  const unassigned = employee("staff.app", first.id);
  unassigned.homeRoomInstanceId = null;

  const roomRow = ({ id, roomDefinitionId, upgradeLevel, x, y, orientation }: typeof second) =>
    [id, roomDefinitionId, upgradeLevel, x, y, orientation];
  const doorRow = ({ id, roomId, side, offset, exterior }: typeof secondDoor) => [id, roomId, side, offset, exterior];
  const rooms = [roomRow(first), roomRow(second)];
  const doors = [doorRow(secondDoor), doorRow(firstDoor)];
  const assigned = [[secondStaff.id, second.id], [firstStaff.id, first.id]];
  const setupRoot = "setup:room.examination";
  advanceGuidanceTips(state, context);
  expect(tips.observations[setupRoot]?.signature).toBe(JSON.stringify([rooms, doors, assigned]));
  expect(tips.observations["staff-welfare"]?.signature).toBe(JSON.stringify([rooms, doors, [...assigned, [unassigned.id, null]]]));

  state.facilityTick++;
  state.doors.reverse();
  advanceGuidanceTips(state, context);
  expect(tips.observations[setupRoot]).toEqual({
    signature: JSON.stringify([rooms, [doors[1], doors[0]], assigned]),
    changedAtTick: state.facilityTick,
  });
});
