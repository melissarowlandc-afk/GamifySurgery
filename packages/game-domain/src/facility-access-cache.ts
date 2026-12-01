import { facilityDefinitionReader, facilityNavigationKey } from "./facilityNavigation";
import { validateFacilityAccess, type FacilityAccessValidation } from "./doors";
import type { CardinalDirection, DomainContext, GameState } from "./types";

export interface FacilityAccessProof {
  readonly validation: Readonly<Omit<FacilityAccessValidation, "issues" | "unreachableRoomIds">> & {
    readonly issues: readonly string[];
    readonly unreachableRoomIds: readonly string[];
  };
  // The projected list and its rows are frozen. Keep the array shape used by
  // facility view adapters that also accept ordinary, mutable fixtures.
  readonly doors: Readonly<{
    instanceId: string;
    roomInstanceId: string;
    side: CardinalDirection;
    offset: number;
    exterior: boolean;
    connectionValid: boolean;
    adjacentRoomInstanceId: string | null;
    blockedReason?: string;
  }>[];
}

/**
 * Whole-facility door and reachability validation depends only on room
 * placement and doors, yet operational, staffing, scheduling, condition and
 * view checks ask for it dozens of times per facility minute. Recomputing it
 * each time dominated tick cost in large clinics. Command guidance flags wrap
 * the context every tick; they do not change access. Reuse the last result for
 * the facility definition, checking actual layout/definitions on every call.
 */
const facilityAccessValidationCache = new WeakMap<
  DomainContext["balanceRelease"]["facility"],
  { layoutKey: string; width: number; height: number; protectedKey: string; proof: FacilityAccessProof }
>();

/** A worker's immutable projection for this exact published state may supply
 * the same proof, so first opening Build does not validate its doors again. */
export function getCachedFacilityAccessProof(
  state: Pick<GameState, "rooms" | "doors">,
  context: DomainContext,
  projected?: FacilityAccessProof,
): FacilityAccessProof {
  const facility = context.balanceRelease.facility;
  const readDefinition = facilityDefinitionReader(context);
  const layoutKey = facilityNavigationKey(state.rooms, state.doors, readDefinition);
  const protectedKey = JSON.stringify(facility.protectedRoomDefinitionIds);
  let cached = facilityAccessValidationCache.get(facility);
  if (!cached || cached.layoutKey !== layoutKey || cached.width !== facility.gridWidth ||
      cached.height !== facility.gridHeight || cached.protectedKey !== protectedKey) {
    cached = {
      layoutKey, width: facility.gridWidth, height: facility.gridHeight, protectedKey,
      proof: projected ?? proveFacilityAccess(state, context, readDefinition),
    };
    facilityAccessValidationCache.set(facility, cached);
  }
  return cached.proof;
}

function proveFacilityAccess(
  state: Pick<GameState, "rooms" | "doors">,
  context: DomainContext,
  readDefinition: ReturnType<typeof facilityDefinitionReader>,
): FacilityAccessProof {
  const facility = context.balanceRelease.facility;
  const doors: FacilityAccessProof["doors"][number][] = [];
  const validation = validateFacilityAccess(state.rooms, state.doors, readDefinition,
    facility.gridWidth, facility.gridHeight, new Set(facility.protectedRoomDefinitionIds), (door, result) => {
      doors.push(Object.freeze({
        instanceId: door.id, roomInstanceId: door.roomId, side: door.side,
        offset: door.offset, exterior: door.exterior,
        connectionValid: result.valid && (door.exterior || result.adjacentRoomId !== null),
        adjacentRoomInstanceId: result.adjacentRoomId,
        ...(result.valid ? {} : { blockedReason: result.reason ?? "This door does not connect." }),
      }));
    });
  Object.freeze(validation.issues);
  Object.freeze(validation.unreachableRoomIds);
  Object.freeze(doors);
  return { validation: Object.freeze(validation), doors };
}

export function getCachedFacilityAccessValidation(
  state: Pick<GameState, "rooms" | "doors">,
  context: DomainContext,
): FacilityAccessValidation {
  const { validation } = getCachedFacilityAccessProof(state, context);
  // Domain callers still receive their own arrays.
  return {
    ...validation,
    issues: [...validation.issues],
    unreachableRoomIds: [...validation.unreachableRoomIds],
  };
}
