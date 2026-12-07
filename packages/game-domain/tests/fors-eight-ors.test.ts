import { expect, it } from "vitest";
import { getServiceIncomeLine } from "@gamify-surgery/balance-config";
import {
  findDeterministicFacilityPath, getBuildExitAccessValidation, getCapacityScaledArrivalCadenceMinutes,
  getDoorCells, getFunctionalScheduledAmbulatoryOperationCapacity, getNewPeriopServiceOperationPhases,
  getRoomCareAnchor, getRoomCareStations, getRoomDefinition, getRoomStaffCapacity, isEmployeeAssignedToOperationalRoom,
  isRoomOperationalForFacilityWork, PROTOTYPE_DOMAIN_CONTEXT as context, type GameState, type GridPoint,
} from "../src";
import { withFacilityRouteGraphBuildObserverForTest } from "../src/facilityNavigation";
import {
  check, fifthPeriopSite, ForsClinic, operatingRoom, operatingRoomPlacement, orDoor, orNurse, ors,
  orSites, periopNurse, periopRoom, recoveryRooms, roster, routineOr, seedOperatingRooms, staffedSurgicalWing, surgeon, surgicalWing,
} from "./fors-eight-ors.fixture";

const cap = 8;
const orDefinition = getRoomDefinition(operatingRoom)!;
const periopDefinition = getRoomDefinition(periopRoom)!;
const routineCapacity = (state: GameState) => getFunctionalScheduledAmbulatoryOperationCapacity(state, context);
const scheduled = (state: GameState) => state.serviceOperations.filter(op => op.incomeLineId === routineOr && op.actorKind === "visitor");

function expectLegal(state: GameState) {
  expect(getBuildExitAccessValidation(state, context)).toMatchObject({ valid: true, issues: [], unreachableRoomIds: [] });
}

function beds(state: GameState) {
  return recoveryRooms(state).map(room => getRoomCareStations(room, periopDefinition, state.doors, state.rooms, getRoomDefinition));
}

it.each([3, 4, 5])("Level %i builds eight reachable ORs and refuses the ninth at a legal site", level => {
  const clinic = surgicalWing({ level });
  for (let index = 0; index < cap; index++) {
    if (index === cap - 1) {
      const openSlot = new ForsClinic(clinic.state, "free-site");
      const ninth = operatingRoomPlacement(cap);
      openSlot.apply(ninth);
      openSlot.connect(ninth.roomId, orDoor);
      expectLegal(openSlot.state);
    }
    const placement = operatingRoomPlacement(index);
    const cash = clinic.state.cashCents;
    const receipt = clinic.command(placement);
    expect(receipt?.status, `OR ${index + 1} at Level ${level}: ${receipt?.message}`).toBe("applied");
    clinic.connect(placement.roomId, orDoor);
    expect(ors(clinic.state)).toHaveLength(index + 1);
    expect(clinic.state.cashCents).toBe(cash - orDefinition.constructionCost * 100);
  }
  expectLegal(clinic.state);
  const eight = clinic.state;
  expect(clinic.command(operatingRoomPlacement(cap))).toMatchObject({
    status: "rejected", message: `${orDefinition.displayName} has reached its maximum of 8.`,
  });
  expect(clinic.state).toMatchObject({ rooms: eight.rooms, doors: eight.doors, cashCents: eight.cashCents, facilityTick: eight.facilityTick });
});

it("keeps the Level 2 OR lock, the recovery prerequisite and ordinary collision refusal", () => {
  const locked = surgicalWing({ level: 2 });
  expect(locked.command(operatingRoomPlacement(0))).toMatchObject({ status: "rejected", message: expect.stringMatching(/unlock.*Level 3/i) });
  const noRecovery = surgicalWing({ level: 3, periops: 0 });
  expect(noRecovery.command(operatingRoomPlacement(0))).toMatchObject({ status: "rejected", message: `Build ${periopDefinition.displayName} first.` });
  const open = surgicalWing({ level: 3 });
  open.apply(operatingRoomPlacement(0));
  expect(open.command(operatingRoomPlacement(1, orSites[0]!))).toMatchObject({
    status: "rejected", message: "The room overlaps an existing room.",
  });
});

it("keeps four Peri-op rooms and refuses a fifth at a legal site", () => {
  const newPeriop = { type: "PLACE_ROOM", roomDefinitionId: periopRoom, roomId: "fors.periop.5", ...fifthPeriopSite } as const;
  const vacant = surgicalWing({ periops: 3 });
  vacant.apply(newPeriop);
  vacant.connect(newPeriop.roomId, { side: "north", offset: 1 });
  expectLegal(vacant.state);
  const full = surgicalWing();
  const before = full.state;
  expect(recoveryRooms(before)).toHaveLength(4);
  expect(full.command(newPeriop)).toMatchObject({ status: "rejected", message: `${periopDefinition.displayName} has reached its maximum of 4.` });
  expect(full.state).toMatchObject({ rooms: before.rooms, doors: before.doors, cashCents: before.cashCents });
});

it("hires eight OR Nurses with distinct stills, then reaches the eight-post maximum", () => {
  const clinic = seedOperatingRooms(surgicalWing(), cap);
  expectLegal(clinic.state);
  expect(getRoomStaffCapacity(clinic.state, orNurse).capacity).toBe(cap);
  for (let ordinal = 1; ordinal <= cap; ordinal++) {
    const receipt = clinic.hire(orNurse, ordinal);
    expect(receipt?.status, `OR Nurse hire ${ordinal}: ${receipt?.message}`).toBe("applied");
  }
  const nurses = roster(clinic.state, orNurse);
  const stills = nurses.map(employee => employee.appearance.stillId);
  expect(stills).toHaveLength(cap);
  expect(stills.every(Boolean)).toBe(true);
  expect(new Set(stills).size).toBe(cap);
  expect(new Set(nurses.map(employee => employee.homeRoomInstanceId))).toEqual(new Set(ors(clinic.state).map(room => room.id)));
  expect(clinic.hire(orNurse, cap + 1)).toMatchObject({ status: "rejected", message: expect.stringContaining("8/8 built-room maximum") });
});

it("provides eight routine OR units with usable beds in four reachable Peri-op rooms", () => {
  const { state } = staffedSurgicalWing();
  expectLegal(state);
  expect(ors(state)).toHaveLength(cap);
  expect([...ors(state), ...recoveryRooms(state)].every(room => isRoomOperationalForFacilityWork(state, room.id))).toBe(true);
  expect(beds(state).map(rows => rows.length)).toEqual([8, 8, 8, 8]);
  for (const [role, expected] of [[orNurse, 8], [periopNurse, 8], [surgeon, 7]] as const) {
    expect(roster(state, role)).toHaveLength(expected);
    expect(roster(state, role).every(employee => isEmployeeAssignedToOperationalRoom(state, employee.id))).toBe(true);
  }
  expect(routineCapacity(state)).toBe(cap);
});

it.each([
  { role: orNurse, retained: 3, units: 3 },
  { role: periopNurse, retained: 2, units: 2 },
  { role: surgeon, retained: 2, units: 3 },
] as const)("uses the true $role limit of $units routine units, including the founder when relevant", ({ role, retained, units }) => {
  const { state } = staffedSurgicalWing();
  const remaining = new Set(roster(state, role).slice(0, retained).map(employee => employee.id));
  const short = { ...state, employees: state.employees.filter(employee => employee.staffRoleDefinitionId !== role || remaining.has(employee.id)) };
  expect(routineCapacity(short)).toBe(units);
});

it("uses one remaining bed even with two Peri-op Nurses and eight reachable ORs", () => {
  const { state } = staffedSurgicalWing(true);
  expectLegal(state);
  expect(ors(state)).toHaveLength(cap);
  expect(roster(state, periopNurse)).toHaveLength(2);
  expect(beds(state).map(rows => rows.map(bed => bed.id))).toEqual([["S4"]]);
  expect(routineCapacity(state)).toBe(1);
});

const cadence = getCapacityScaledArrivalCadenceMinutes(getServiceIncomeLine(routineOr)!.operation!.arrivalCadenceMinutes!, cap);

function busyDeadline(state: GameState) {
  const front = state.rooms.find(room => room.roomDefinitionId === "room.front_desk")!;
  const entrance = state.doors.find(door => door.roomId === front.id && door.exterior)!;
  const cells = getDoorCells(entrance, front, getRoomDefinition(front.roomDefinitionId)!)!;
  const { gridWidth, characterTravelTilesPerTick: speed } = context.balanceRelease.facility;
  const sidewalk = Math.max(cells.outside.x + 2, gridWidth + 1 - cells.outside.x) + 1;
  const roomWalk = (from: GridPoint, to: GridPoint) => {
    const path = findDeterministicFacilityPath(from, to, state.rooms, state.doors, getRoomDefinition);
    check(path.length > 0, `No legal walk from ${JSON.stringify(from)} to ${JSON.stringify(to)}`);
    return path.length - 1;
  };
  const minutes = (edges: number) => Math.ceil(edges / speed);
  const bedPoints = beds(state).flat().map(bed => bed.patientAnchor);
  const orPoints = ors(state).map(room => getRoomCareAnchor(room, orDefinition, "patient"));
  const entryWalk = Math.max(...bedPoints.map(bed => roomWalk(cells.inside, bed)));
  const transferWalk = Math.max(...bedPoints.flatMap(bed => orPoints.map(point => roomWalk(bed, point))));
  const preparation = getNewPeriopServiceOperationPhases(routineOr)!.find(phase => phase.id === "periop_preparation")!;
  // The first live tick schedules the first opportunity. Allow the whole
  // eight-visit wave, prep, each rounded walking leg and one dispatch cadence.
  return state.facilityTick + 1 + cap * cadence + preparation.durationMinutes +
    minutes(sidewalk) + minutes(entryWalk) + minutes(transferWalk) + cadence;
}

it("automatically admits at the eight-OR cadence and runs eight distinct operating clocks at once", () => {
  const clinic = staffedSurgicalWing();
  const open = clinic.state;
  const expectedRoomIds = new Set(ors(open).map(room => room.id));
  expectLegal(open);
  const deadline = busyDeadline(open);
  const operating = () => scheduled(clinic.state).filter(op => op.status === "in_service" &&
    op.frozenOperationPhases?.[op.phaseIndex]?.roomDefinitionId === operatingRoom &&
    (op.phaseEndsAtFacilityTick ?? 0) > clinic.state.facilityTick);
  clinic.apply({ type: "SET_SERVICE_APPOINTMENTS_ENABLED", enabled: true });
  clinic.apply({ type: "SET_PAUSED", paused: false });
  let peak = 0;
  while (clinic.state.facilityTick < deadline && peak < cap) {
    clinic.tick();
    peak = Math.max(peak, operating().length);
  }
  const arrivals = scheduled(clinic.state).map(op => op.createdAtFacilityTick);
  expect(peak, `By tick ${deadline}, routine arrivals at ${arrivals.join(", ")} reached ${peak} simultaneous OR clocks`).toBe(cap);
  expect(arrivals.slice(1, cap).map((tick, index) => tick - arrivals[index]!)).toEqual(Array(cap - 1).fill(cadence));
  const active = operating();
  expect(new Set(active.flatMap(op => op.reservedRoomInstanceIds).filter(id => expectedRoomIds.has(id)))).toEqual(expectedRoomIds);
  const providers = active.map(op => op.providerReservation?.kind === "employee" ? op.providerReservation.employeeId : op.providerReservation?.kind);
  expect(providers.filter(id => id === "founder")).toHaveLength(1);
  expect(new Set(providers)).toEqual(new Set(["founder", ...roster(open, surgeon).map(employee => employee.id)]));
  expect(new Set(active.map(op => `${op.periopBedReservation?.roomInstanceId}:${op.periopBedReservation?.bedId}`)).size).toBe(cap);
  const circulating = active.flatMap(op => op.reservedEmployeeIds).filter(id => roster(open, orNurse).some(nurse => nurse.id === id));
  expect(circulating).toHaveLength(cap);
  expect(new Set(circulating).size).toBe(cap);
});

it("does no full route-graph builds on ordinary warmed ticks in the eight-room wing", () => {
  const clinic = staffedSurgicalWing();
  clinic.apply({ type: "SET_PAUSED", paused: false });
  clinic.tick();
  const built: string[] = [];
  const before = clinic.state.facilityTick;
  withFacilityRouteGraphBuildObserverForTest(key => built.push(key), () => {
    for (let minute = 0; minute < 8; minute++) clinic.tick();
  });
  expect(clinic.state.facilityTick).toBe(before + 8);
  expect(built).toEqual([]);
});
