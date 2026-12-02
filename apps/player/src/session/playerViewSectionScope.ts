import type { GameState } from "@gamify-surgery/game-domain";
import type { ClinicAlertReuse } from "./alertsEventsViewModel";
import type { ClinicFeedFacility } from "./clinicFeedInputs";
import type { StaffPanelReuse } from "./staffPanelView";

export interface PlayerViewSections {
  staff: StaffPanelReuse;
  alerts: ClinicAlertReuse;
  facility?: ClinicFeedFacility;
}

let current: { state: GameState; sections: PlayerViewSections } | undefined;

/** Projection is synchronous. The engine owns the retained generations and
 * the ordinary full-projection entry point can still run independently. */
export function withPlayerViewSections<T>(state: GameState, sections: PlayerViewSections, read: () => T): T {
  const previous = current;
  current = { state, sections };
  try {
    return read();
  } finally {
    current = previous;
  }
}

export function playerViewSections(state: GameState): PlayerViewSections | undefined {
  return current?.state === state ? current.sections : undefined;
}
