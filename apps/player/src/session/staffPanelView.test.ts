import { describe, expect, it } from "vitest";
import { createInitialGameState, getStaffRoleDefinition } from "@gamify-surgery/game-domain";
import { readClinicFeedFacility } from "./clinicFeedInputs";
import { projectStaffPanel, type StaffPanelReuse } from "./staffPanelView";

describe("staff panel reuse", () => {
  it("shares an affordable quote through cash changes and refreshes a displayed shortfall", () => {
    const state = createInitialGameState();
    state.facilityLevel = 1;
    const role = getStaffRoleDefinition("staff.receptionist")!;
    const cache: StaffPanelReuse = {};
    const placed = new Set(state.rooms.map(room => room.roomDefinitionId));
    const facility = readClinicFeedFacility(state);
    const atCash = (cash: number) => {
      state.cash = cash;
      state.cashCents = cash * 100;
      return projectStaffPanel(state, placed, false, 0, cache, facility);
    };
    const open = atCash(role.hiringCost);
    expect(open.staffOptions.find(option => option.id === role.id)?.enabled).toBe(true);
    expect(atCash(role.hiringCost + 15).staffOptions).toBe(open.staffOptions);
    const capacities = cache.capacity;
    const short = atCash(role.hiringCost - 1);
    expect(short.staffOptions.find(option => option.id === role.id)?.blockedReason).toBe("Need $1 more.");
    expect(atCash(role.hiringCost - 2).staffOptions.find(option => option.id === role.id)?.blockedReason).toBe("Need $2 more.");
    expect(cache.capacity).toBe(capacities);
  });
});
