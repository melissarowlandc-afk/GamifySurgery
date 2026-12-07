import { expect, it } from "vitest";
import { getFacilityAccessValidation } from "@gamify-surgery/game-domain";
import {
  actor, blockedExit, companion, context, deviceReopen, disconnectedRetainedCompanion, paidDischargeClinic,
  publicExit, retainedGardenCompanion, samePoint, serviceExitBound, westDoor,
} from "../../../../packages/game-domain/tests/b024-clinic.fixture";
import { describeFacilityCharacter } from "./characterActivityPresentation";

it("Case 1: the reachable paid departure clears the companion's connected-exit tooltip", () => {
  const { clinic, id } = paidDischargeClinic();
  const paired = companion(clinic.state, id)!;
  const bound = serviceExitBound(clinic.state, id);
  const character = { kind: "companion" as const, id: paired.id };
  expect(describeFacilityCharacter(clinic.state, character)?.name).toContain(paired.displayName);

  const walking = clinic.advanceUntil(state => {
    const current = companion(state, id);
    const tooltip = describeFacilityCharacter(state, character);
    return !!current?.location && !samePoint(current.location, paired.location) &&
      tooltip != null && tooltip.activity !== blockedExit;
  }, bound.minutes);
  expect(walking, `The companion tooltip still reads "${describeFacilityCharacter(clinic.state, character)?.activity}" after ${bound.minutes} minutes`).toBe(true);
});

it("Case 6: a loaded companion on the native Garden bench shows real movement instead of an access wait", () => {
  const { clinic, id, bench, minutes } = retainedGardenCompanion();
  clinic.state = deviceReopen(clinic.state);
  expect(actor(clinic.state, id)?.location).toEqual(bench);
  expect(getFacilityAccessValidation(clinic.state, context).valid).toBe(true);
  const character = { kind: "companion" as const, id };
  expect(describeFacilityCharacter(clinic.state, character)).not.toBeNull();
  clinic.play();
  const walking = clinic.advanceUntil(state => {
    const current = actor(state, id);
    const tooltip = describeFacilityCharacter(state, character);
    return !!current?.location && !samePoint(current.location, bench) && tooltip != null && tooltip.activity !== blockedExit;
  }, minutes);
  expect(walking, `Garden companion tooltip after ${minutes} released walking minutes: ${describeFacilityCharacter(clinic.state, character)?.activity}`).toBe(true);
});

it("Case 6 control: the exact access tooltip appears with a genuinely missing door and clears on replacement", () => {
  const { clinic, id } = disconnectedRetainedCompanion();
  const character = { kind: "companion" as const, id };
  const held = actor(clinic.state, id)!.location!;
  expect(getFacilityAccessValidation(clinic.state, context).valid).toBe(false);
  clinic.tick();
  expect(actor(clinic.state, id)?.location).toEqual(held);
  expect(describeFacilityCharacter(clinic.state, character)?.activity).toBe(blockedExit);
  clinic.apply(westDoor);
  expect(getFacilityAccessValidation(clinic.state, context).valid).toBe(true);
  const legal = publicExit(clinic.state, held);
  clinic.tick();
  expect(describeFacilityCharacter(clinic.state, character)?.activity).not.toBe(blockedExit);
  expect(clinic.advanceUntil(state => actor(state, id)?.lifecycle === "departed", legal.length - 1)).toBe(true);
});
