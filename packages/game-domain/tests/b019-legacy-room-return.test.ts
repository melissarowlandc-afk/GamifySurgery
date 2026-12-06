import { expect, it } from "vitest";
import {
  deserializeGameState, findCareAwareFacilityPath, gameReducer, getEncounterPatientLocation,
  getFacilityAccessValidation, serializeGameState,
} from "../src";
import { createFrozenServiceRouteTiming } from "../src/patient-travel";
import { pending, timingFixture } from "./diagnostic-timing-fixtures";

it("keeps a verified legacy return to its translated exam and does not delay arrival on Play", () => {
  const { state, context, encounter, addRoom } = timingFixture();
  const { room: imaging } = addRoom("room.ultrasound", "staff.imaging_technician");
  const route = context.balanceRelease.services.find(service => service.id === "service.ultrasound")!
    .routes.find(row => row.id === "route.ultrasound.in_house")!;
  const timing = createFrozenServiceRouteTiming(state, context, route, new Set([imaging.id]), true)!;
  const travel = timing.patientTravel!;
  const origin = state.rooms.find(room => room.id === travel.originRoomInstanceId)!;
  const oldEndpoint = travel.returnPath.at(-1)!;
  const endpoint = { x: oldEndpoint.x, y: oldEndpoint.y + 1 };
  const position = travel.returnPath[0]!;
  Object.assign(encounter, {
    lifecycle: "active_pending_result",
    patientLocation: position,
    pendingResult: { ...pending(), ...timing, routeId: route.id, dueTick: timing.durationTicks },
  });
  state.serviceAppointmentsEnabled = false;
  state.facilityTick = travel.serviceCompletionTick;
  state.paused = true;

  const moved = gameReducer(state, { type: "MOVE_ROOM", roomId: origin.id, x: origin.x, y: origin.y + 1, operationId: "legacy-return.move" }, context);
  expect(moved.operationReceipts["legacy-return.move"]?.status).toBe("applied");
  expect(getFacilityAccessValidation(moved, context).valid).toBe(true);
  const editedTravel = moved.encounters[encounter.id]!.pendingResult!.patientTravel!;
  const legal = findCareAwareFacilityPath(moved, context, position, endpoint, new Set([origin.id, imaging.id]));
  expect(editedTravel.returnPath).toEqual(legal);
  expect(editedTravel.returnArrivalTick).toBe(travel.returnArrivalTick);
  const saved = deserializeGameState(serializeGameState(moved), context);
  const playing = gameReducer(saved, { type: "SET_PAUSED", paused: false, operationId: "legacy-return.play" }, context);
  const firstMinute = gameReducer(playing, { type: "ADVANCE_TICK", operationId: "legacy-return.tick" }, context);

  expect(firstMinute.facilityTick).toBe(playing.facilityTick + 1);
  expect(firstMinute.encounters[encounter.id]!.pendingResult!.patientTravel).toEqual(editedTravel);
  expect(getEncounterPatientLocation(firstMinute, encounter.id)).toEqual(editedTravel.returnPath[travel.tilesPerTick]);
});
