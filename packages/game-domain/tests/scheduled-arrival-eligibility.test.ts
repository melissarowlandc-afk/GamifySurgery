import { expect, it, vi } from "vitest";
import { advanceServiceOperations, createInitialGameState, PROTOTYPE_DOMAIN_CONTEXT } from "../src";
import * as selectors from "../src/selectors";

it("clears disabled appointment clocks without deriving installed eligibility", () => {
  const state = createInitialGameState();
  state.facilityLevel = 5;
  state.serviceAppointmentsEnabled = false;
  state.nextServiceAppointmentTicks = {
    "income.endoscopy": 3,
    "income.advanced_endoscopy": 4,
    "income.bladder_scan": 5,
    "income.app_consult:exam": 6,
    "income.app_consult": 7,
    "legacy-key": 8,
  };
  const capabilities = vi.spyOn(selectors, "getCurrentCapabilities");
  try {
    advanceServiceOperations(state, PROTOTYPE_DOMAIN_CONTEXT);

    expect(state.nextServiceAppointmentTicks).toEqual({
      "income.app_consult": 7,
      "legacy-key": 8,
    });
    expect(capabilities).not.toHaveBeenCalled();
  } finally {
    capabilities.mockRestore();
  }
});
