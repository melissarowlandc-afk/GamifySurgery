import { getCachedFacilityAccessProof, PROTOTYPE_DOMAIN_CONTEXT, type GameState } from "@gamify-surgery/game-domain";
import { createPrototypePlayerView, type PrototypePlayerView } from "../viewModels";
import { applyBuildPresentation } from "../buildViewModels";
import { createPatientAvailabilityGuidance } from "../patientAvailabilityViewModel";
import type { OperationalViewArguments } from "./operationalViewProjection";

const normalized = (args: OperationalViewArguments): OperationalViewArguments => [args[0], args[1],
  typeof args[2] === "string" ? args[2] : null, args[3] ?? false,
  typeof args[4] === "string" ? args[4] : null, args[5] ?? 0, undefined, args[7] ?? [], args[8] === undefined ? false : args[8]];

/** Cache the settled Play view. Build controls and camera requests decorate
 * that view without rerunning the broad projection. */
export class OperationalSessionView {
  private readonly supplied = new WeakMap<GameState, { key: string; view: PrototypePlayerView }>();
  private fallback?: { state: GameState; key: string; view: PrototypePlayerView };
  private desiredKey: string | null = null;
  constructor(private readonly install: (args: OperationalViewArguments) => void,
    private readonly projectFallback?: typeof createPrototypePlayerView) {}
  publish(state: GameState, args: OperationalViewArguments | undefined, view: PrototypePlayerView | undefined): void {
    if (args && view) this.supplied.set(state, { key: JSON.stringify(normalized(args)),
      view: args[6] ? { ...view, facility: { ...view.facility, camera: { zoom: 1, panX: 0, panY: 0 } } } : view });
  }
  read(state: GameState, args: OperationalViewArguments): PrototypePlayerView {
    const values = normalized(args);
    const [, , roomDefinitionId, buildMode = false, roomId = null, orientation = 0] = values;
    values[2] = null; values[3] = false; values[4] = null; values[5] = 0;
    const key = JSON.stringify(values);
    if (key !== this.desiredKey) { this.desiredKey = key; this.install(values); }
    const cached = this.supplied.get(state);
    // An explicitly seeded initial projection can already include Build controls.
    const exact = cached && cached.key !== key && cached.key === JSON.stringify(normalized(args));
    let view: PrototypePlayerView;
    if (cached && (cached.key === key || exact)) {
      this.fallback = undefined;
      view = { ...cached.view, patientAvailabilityGuidance: createPatientAvailabilityGuidance(state, Date.now()) };
      if (buildMode) getCachedFacilityAccessProof(state, PROTOTYPE_DOMAIN_CONTEXT,
        { validation: view.buildAccess, doors: view.facility.doors });
    } else if (this.fallback?.state === state && this.fallback.key === key) {
      view = { ...this.fallback.view, patientAvailabilityGuidance: createPatientAvailabilityGuidance(state, Date.now()) };
    } else {
      view = (this.projectFallback ?? createPrototypePlayerView)(state, ...values);
      this.fallback = { state, key, view };
    }
    if (!exact) view = applyBuildPresentation(state, view, roomDefinitionId, buildMode, roomId, orientation);
    return args[6] ? { ...view, facility: { ...view.facility, camera: args[6] } } : view;
  }
}
