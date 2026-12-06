import {
  createDeterministicRandom, createInitialGameState, deterministicInteger, deserializeGameState, gameReducer,
  getConceptReviewCount, getCurrentQuestion, getEmployeeArrival, getPeriopNurseStandingPoints, getRoomCareStations, getRoomDefinition, getRoomNavigationAnchor,
  getRoomStaffCapacity, getRotatedFootprint, getStaffRoleDefinition, operatingDayMinutes,
  PROTOTYPE_DOMAIN_CONTEXT as context, selectStaffStillId, serializeGameState, validateDoorPlacement,
  type DoorState, type EmployeeState, type GameCommand, type GameState, type PlacedRoom,
} from "@gamify-surgery/game-domain";
import type { SharedSpaceFixture } from "./periop-shared-working-space-fixture";

export { context };
export const day = operatingDayMinutes(context);
export const front = "room.instance.founder_desk";
export const never = Number.MAX_SAFE_INTEGER;
export const person = "synthetic.staff.welfare";
export const syntheticName = "Mara Ellison";

// These are the design's sparse native JSON facts. They are asserted at real
// serialization boundaries without requiring an extra test-facing domain API.
export type SavedStaff = EmployeeState & {
  payReviewAtTick?: number;
  payHighWater?: number;
  payStrainU?: number;
  resignationNotice?: [number] | [number, 1 | 2];
};
export type SavedClinic = Omit<GameState, "employees"> & {
  staffWelfareStartedAtTick?: number;
  staffWelfareSettledAtTick?: number;
  employees: SavedStaff[];
};

export function member(state: GameState, id = person): SavedStaff {
  const employee = state.employees.find(row => row.id === id);
  if (!employee) throw new Error(`Synthetic employee ${id} is absent at minute ${state.facilityTick}`);
  return employee;
}

export function quietClinic(seed: string, level: GameState["facilityLevel"] = 3): GameState {
  const state = createInitialGameState(context, {
    campaignId: `campaign.welfare.${seed}`, campaignSeed: seed, createdAtRealMs: 1_800_000_000_000,
  });
  // Opening shape of a legacy synthetic clinic. Finance and all care clocks
  // run normally. Isolate voluntary actions from unrelated random arrivals.
  state.facilityLevel = level;
  state.encounters = {};
  state.serviceAppointmentsEnabled = false;
  state.nextRoutineArrivalTick = state.nextEmployeeDiscussionTick = state.nextExternalRetailOpportunityTick = never;
  state.environment.nextLitterSpawnTick = state.environment.nextWaterCoolerDrainTick = state.environment.nextAmbientPedestrianTick = never;
  state.environment.ambientPedestrians = [];
  state.environment.pendingFounderConsult = null;
  state.environment.founderActivity = null;
  state.retailNextOpportunityTicks["founder:founder"] = never;
  return legacySave(state, { cashCents: 5_000_000 });
}

/** Build an old synthetic snapshot. Salary, mood and bank balance enter only
 * through this legacy-fixture boundary or the game's own commands. */
export function legacySave(state: GameState, options: {
  tick?: number;
  cashCents?: number;
  moods?: Readonly<Record<string, number>>;
  nextPosting?: number;
} = {}): SavedClinic {
  const saved = structuredClone(state) as SavedClinic;
  delete saved.staffWelfareStartedAtTick;
  delete saved.staffWelfareSettledAtTick;
  for (const employee of saved.employees) {
    delete employee.payHighWater;
    delete employee.payReviewAtTick;
    delete employee.payStrainU;
    delete employee.resignationNotice;
    const mood = options.moods?.[employee.id];
    if (mood !== undefined) employee.morale = mood;
  }
  if (options.cashCents !== undefined) {
    saved.cashCents = options.cashCents;
    saved.cash = options.cashCents / 100;
  }
  if (options.tick !== undefined) {
    saved.facilityTick = options.tick;
    const interval = context.balanceRelease.economy.postingIntervalMinutes;
    saved.nextFinancialPostingTick = (Math.floor(options.tick / interval) + 1) * interval;
  }
  if (options.nextPosting !== undefined) saved.nextFinancialPostingTick = options.nextPosting;
  return saved;
}

export function native(state: GameState): SavedClinic {
  return deserializeGameState(serializeGameState(state), context);
}

export function apply(state: GameState, command: GameCommand): GameState {
  const next = gameReducer(state, command, context);
  const receipt = next.operationReceipts[command.operationId];
  if (receipt?.status !== "applied") throw new Error(`${command.type} ${command.operationId} rejected: ${receipt?.message}`);
  return next;
}

export function advance(state: GameState, minutes = 1, label = "clock"): GameState {
  for (let minute = 0; minute < minutes; minute++) {
    const tick = state.facilityTick + 1;
    state = apply(state, {
      type: "ADVANCE_TICK", operationId: `welfare.${label}.${tick}`,
      advancedAtRealMs: state.createdAtRealMs + tick * 1_000,
    });
    if (state.facilityTick !== tick) throw new Error(`Synthetic clock ${label} did not advance to ${tick}`);
  }
  return state;
}

export function until(state: GameState, bound: number, predicate: (candidate: GameState) => boolean, label: string): GameState {
  for (let elapsed = 0; elapsed <= bound; elapsed++) {
    if (predicate(state)) return state;
    if (elapsed < bound) state = advance(state, 1, label);
  }
  throw new Error(`${label} did not occur within ${bound} real facility minutes (tick ${state.facilityTick})`);
}

export function hire(state: GameState, role = "staff.receptionist", id = person, displayName?: string): GameState {
  const next = apply(state, { type: "HIRE_STAFF", operationId: `welfare.hire.${id}`,
    employeeId: id, staffRoleDefinitionId: role, ...(displayName ? { displayName } : {}) });
  next.retailNextOpportunityTicks[`employee:${id}`] = never; // isolate autonomous shopping in this synthetic fixture
  return next;
}

export function wage(state: GameState, dollars: number, id = person, operationId = `welfare.pay.${id}.${state.facilityTick}.${dollars}`): GameState {
  return apply(state, { type: "SET_EMPLOYEE_SALARY", employeeId: id, salaryPerExpenseInterval: dollars, operationId });
}

export function roleOf(state: GameState, employeeId = person) {
  return getStaffRoleDefinition(member(state, employeeId).staffRoleDefinitionId, context)!;
}

export function expectedHourlyPay(employee: EmployeeState, role: ReturnType<typeof roleOf>, tick: number) {
  const shiftStart = Math.floor(tick / day) * day;
  const tenure = Math.max(0, Math.floor((shiftStart - employee.hiredAtFacilityTick) / day));
  const ceiling = role.minimumSalaryPerExpenseInterval + role.salaryAdjustmentStep *
    Math.floor((role.maximumSalaryPerExpenseInterval - role.minimumSalaryPerExpenseInterval) / role.salaryAdjustmentStep);
  return Math.min(ceiling, role.salaryPerExpenseInterval * (1 + .05 * (employee.trainingLevel - 1) + Math.min(.20, .01 * Math.max(0, tenure - 2))));
}

export function openingPayInterval(state: GameState) {
  const employee = member(state);
  const role = roleOf(state);
  const expected = expectedHourlyPay(employee, role, state.facilityTick);
  const deficit = 1 - role.minimumSalaryPerExpenseInterval / expected;
  const oldRate = Math.round((.5 + 8 * deficit) * 1_000_000 / day);
  const pressureBeforeRestore = oldRate * (day - 1);
  // In the mature receptionist fixture the restored-rate target is below the
  // accrued old-rate pressure, with at least a full minute of recovery room.
  const restoredDeficit = Math.max(0, 1 - role.salaryPerExpenseInterval / expected);
  const reviewAge = Math.max(0, Math.floor((state.facilityTick - employee.hiredAtFacilityTick) / day) - 2);
  const restoredTarget = 1_000_000 * (100 * restoredDeficit + Math.min(16, 1.5 * reviewAge));
  const oneMinuteRecovery = Math.round(4 * 1_000_000 / day);
  if (pressureBeforeRestore - restoredTarget < oneMinuteRecovery) throw new Error("The pay fixture must land in the recovery interval");
  return { pressureBeforeRestore, pressureAfterRestore: pressureBeforeRestore - oneMinuteRecovery };
}

const hallAt = (state: GameState, x: number, y: number) => {
  if (state.rooms.some(room => room.x === x && room.y === y)) return;
  state.rooms.push({ id: `welfare.hall.${x}.${y}`, roomDefinitionId: "room.hallway", x, y,
    orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 });
};

function connect(state: GameState, room: PlacedRoom, side: DoorState["side"], id: string) {
  const definition = getRoomDefinition(room.roomDefinitionId, context)!;
  const width = side === "north" || side === "south" ? definition.width : definition.height;
  const facility = context.balanceRelease.facility;
  for (let offset = 0; offset < width; offset++) {
    const door = { id, roomId: room.id, side, offset, exterior: false };
    if (!validateDoorPlacement(door, state.rooms, state.doors, getRoomDefinition, facility.gridWidth,
      facility.gridHeight, new Set(facility.protectedRoomDefinitionIds)).valid) continue;
    state.doors.push(door);
    return;
  }
  throw new Error(`Synthetic ${room.id} has no legal ${side} door`);
}

/** Art-free bay along a short corridor, using the shipped room/door masks. */
export function wing(state: GameState, names: readonly string[], options: { x?: number; y?: number; spineX?: number } = {}): void {
  const y = options.y ?? 23;
  const spineX = options.spineX ?? 35;
  let x = options.x ?? 33;
  for (const [index, name] of names.entries()) {
    const definition = getRoomDefinition(`room.${name}`, context)!;
    const room: PlacedRoom = { id: `welfare.${name}.${index}`, roomDefinitionId: definition.id, x, y: y - definition.height,
      orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 };
    state.rooms.push(room);
    for (let column = Math.min(x, spineX); column < Math.max(x + definition.width, spineX + 1); column++) hallAt(state, column, y);
    connect(state, room, "south", `door.${room.id}`);
    x += definition.width;
  }
  for (let row = y; row <= (options.spineX === undefined ? 27 : 22); row++) hallAt(state, spineX, row);
  const entrance = state.rooms.find(room => room.id === front)!;
  if (!state.doors.some(door => door.roomId === front && door.side === "north")) {
    connect(state, entrance, "north", "door.welfare.front");
  }
}

export function nextService(state: GameState, incomeLineId: string, label: string, actorKind: "visitor" | "remote" = "visitor") {
  const next = apply(state, { type: "START_SERVICE_OPERATION", incomeLineId, actorKind, operationId: `welfare.service.${label}` });
  const operation = next.serviceOperations.find(row => !state.serviceOperations.some(before => before.id === row.id));
  if (!operation) throw new Error(`No accepted synthetic service for ${incomeLineId}`);
  return { state: next, id: operation.id };
}

export function paidSeed(employeeIds: readonly string[], notice: number, boundary: number, succeeds = true, basisPoints = 1000) {
  // For a scenario that needs a known transition, choose a seed by the design's
  // published purpose. Population tests use a different, unselected seed set.
  for (let index = 0; index < 5_000; index++) {
    const seed = `welfare-transition-${index}`;
    const success = (id: string) => deterministicInteger(seed, "staff_welfare_resignations",
      `paid/${id}/${notice}/${boundary / day}`, 10_000) < basisPoints;
    if (employeeIds.every(id => success(id) === succeeds)) return seed;
  }
  throw new Error("No seed for the synthetic paid transition");
}

/** Fixed-seed oracle for the published shift opportunity. Calling it does not
 * drive gameplay. Witnesses below still require a real dispatch and work. */
export function breakOpportunity(seed: string, employeeId: string, shift: number, basisPoints: number) {
  const rng = createDeterministicRandom(seed, "staff_welfare_breaks", `${employeeId}/${shift}`);
  return rng.integer(10_000) < basisPoints ? rng.integer(day) : undefined;
}

export function shortBreakSeed(employeeId: string, shift: number, basisPoints: number, limit: number) {
  for (let index = 0; index < 5_000; index++) {
    const seed = `welfare-break-${index}`;
    const offset = breakOpportunity(seed, employeeId, shift, basisPoints);
    if (offset !== undefined && offset >= 2 && offset <= limit) return { seed, offset };
  }
  throw new Error("No seed for the synthetic early break opportunity");
}

export function breakTask(state: GameState, id = person) {
  const task = member(state, id).facilityTask;
  return task?.kind === "take_break" ? task : undefined;
}

export function breakClinic(seed: string, mood = 100) {
  const clinic = quietClinic(seed);
  wing(clinic, ["staff_break", "examination"]);
  const saved = legacySave(hire(clinic, "staff.receptionist", person, syntheticName), { tick: day - 1, moods: { [person]: mood } });
  const employee = member(saved);
  employee.location = employee.path.at(-1)!;
  employee.path = [employee.location];
  employee.pathIndex = 0;
  return native(saved);
}

export function breakTravelBound(state: GameState) {
  // An authored route cannot traverse more tiles than the small clinic plus
  // its public entrance. Use the actual seated duration on top of that bound.
  const tiles = state.rooms.reduce((sum, room) => {
    const definition = getRoomDefinition(room.roomDefinitionId, context)!;
    return sum + definition.width * definition.height;
  }, 1);
  return Math.ceil(tiles / context.balanceRelease.facility.characterTravelTilesPerTick) +
    context.balanceRelease.environment.levelThreeSupport.breakDurationMinutes;
}

/** Earn a real review through a shipped short scenario; only its card and due
 * date are asserted. No authored content or historical save is captured. */
export function earnReview(state: GameState, label: string) {
  const clinicalCase = context.clinicalRelease.cases.find(candidate => candidate.routineEligible && !candidate.participant &&
    candidate.earliestFacilityStage <= state.facilityLevel && !candidate.requiredCapabilityIds.length &&
    candidate.decisionNodes.length === 1 && !candidate.decisionNodes[0]!.resultGateAfter &&
    candidate.decisionNodes[0]!.answerChoices.every(choice => !choice.serviceRequest))!;
  const encounterId = `welfare.review.${label}`;
  let next = apply(state, { type: "ADMIT_PATIENT", caseId: clinicalCase.id, encounterId, patientDisplayName: "Synthetic review visitor",
    arrivalClass: "routine", operationId: `${encounterId}.admitted` });
  next = until(next, day, candidate => candidate.encounters[encounterId]?.checkInStatus === "checked_in", "review check-in");
  next = apply(next, { type: "OPEN_CHART", encounterId, operationId: `${encounterId}.open` });
  next = until(next, day, candidate => Boolean(getCurrentQuestion(candidate, encounterId, context)), "review at chart");
  const node = clinicalCase.decisionNodes[0]!;
  next = apply(next, { type: "SUBMIT_ANSWER", encounterId, decisionNodeId: node.id,
    answerChoiceId: node.answerChoices.find(choice => choice.isCorrect)!.id, reviewedAtMs: state.createdAtRealMs + next.facilityTick * 1_000,
    operationId: `${encounterId}.answer` });
  const concept = node.primaryConceptId;
  if (getConceptReviewCount(next.learningHistories[concept]) !== 1) throw new Error("Synthetic fixture did not earn an FSRS review");
  if (next.encounters[encounterId]?.steps[0]?.status === "feedback_pending") {
    next = apply(next, { type: "ACKNOWLEDGE_DECISION_FEEDBACK", encounterId, decisionNodeId: node.id,
      operationId: encounterId + ".acknowledged" });
  }
  return { state: next, concept };
}

/** Extend B-013 with accepted care at the shared EC/N4 standing point. */
export function occupySharedBedside(fixture: SharedSpaceFixture) {
  const state = fixture.state;
  const child = state.serviceOperations.find(operation => operation.id === fixture.childId)!;
  const room = state.rooms.find(candidate => candidate.id === child.periopBedReservation!.roomInstanceId)!;
  const adjacent = getRoomCareStations(room, getRoomDefinition(room.roomDefinitionId)!, state.doors, state.rooms, getRoomDefinition)
    .find(bed => bed.id === "EC")!;
  child.periopBedReservation = { ...child.periopBedReservation!, bedId: adjacent.id, endpoint: adjacent.patientAnchor };
  child.location = adjacent.patientAnchor;
  child.path = [adjacent.patientAnchor];
  child.pathIndex = 0;
  if (!getPeriopNurseStandingPoints(state, child, context).some(point => point.x === fixture.blockedPoint.x && point.y === fixture.blockedPoint.y)) {
    throw new Error("B-013 adjacent bed must share the older bed's standing point");
  }
  const nurse = state.employees.find(employee => employee.staffRoleDefinitionId === "staff.periop_nurse" && employee.homeRoomInstanceId === room.id)!;
  const opening = fixture.initialTasks.find(row => row.id === child.id)!;
  const task = child.periopNurseAttention!.tasks.find(candidate => candidate.phaseIndex === opening.phaseIndex)!;
  nurse.location = fixture.blockedPoint;
  nurse.path = [fixture.blockedPoint];
  nurse.pathIndex = 0;
  nurse.facilityTask = { kind: "periop_attention", targetId: child.id, workMinutesRemaining: task.remainingMinutes, startedAtFacilityTick: state.facilityTick };
  Object.assign(task, { employeeId: nurse.id, standingPoint: fixture.blockedPoint, startedAtFacilityTick: state.facilityTick,
    lastProgressAtFacilityTick: state.facilityTick });
  return nurse.id;
}

/** An already-supported 49-person legacy roster with legal authored homes.
 * A compact bank layout generates 175 room records without a captured save. */
export function ownerScaleClinic(): SavedClinic {
  let state = quietClinic("owner-scale", 5);
  const occupied = new Set<string>();
  const cells = (room: PlacedRoom) => {
    const shape = getRotatedFootprint(getRoomDefinition(room.roomDefinitionId, context)!, room.orientation);
    return Array.from({ length: shape.height }, (_, dy) => Array.from({ length: shape.width }, (_, dx) => `${room.x + dx},${room.y + dy}`)).flat();
  };
  const mark = (room: PlacedRoom) => cells(room).forEach(key => occupied.add(key));
  state.rooms.forEach(mark);
  const hall = (x: number, y: number) => {
    if (occupied.has(`${x},${y}`)) return;
    hallAt(state, x, y);
    occupied.add(`${x},${y}`);
  };
  for (const y of [7, 19]) for (let x = 14; x <= 57; x++) hall(x, y);
  for (let y = 7; y <= 27; y++) hall(35, y);
  connect(state, state.rooms[0]!, "north", "door.welfare.scale.front");
  const requests = ["periop_recovery", "ambulatory_or", "ambulatory_or", "surgeon_office", "executive_office",
    "laboratory", "phlebotomy", "evs_closet", "pharmacy", "xray", "ultrasound", "ct", "mri", "reading", "staff_gym",
    ...Array<string>(10).fill("examination"), ...Array<string>(3).fill("minor_procedure"),
    ...Array<string>(4).fill("pediatric_examination"), ...Array<string>(2).fill("wound_ostomy"),
    ...Array<string>(5).fill("glp1_telehealth_suite"), ...Array<string>(3).fill("staff_break")];
  const definitions = requests.map(name => getRoomDefinition(`room.${name}`, context)!)
    .sort((a, b) => b.height - a.height || b.width - a.width || a.id.localeCompare(b.id));
  const banks = [7, 19].flatMap(y => [true, false].flatMap(above => [{ y, above, x: 14, end: 33 }, { y, above, x: 38, end: 58 }]));
  for (const [index, definition] of definitions.entries()) {
    let placed = false;
    for (const bank of banks) {
      if (bank.x + definition.width > bank.end || ((!bank.above || bank.y === 19) && definition.height > 4)) continue;
      const room: PlacedRoom = { id: `welfare.scale.${index}`, roomDefinitionId: definition.id,
        x: bank.x, y: bank.above ? bank.y - definition.height : bank.y + 1,
        orientation: 0, doorSide: null, upgradeLevel: 1, cleanliness: 100 };
      if (cells(room).some(key => occupied.has(key))) continue;
      state.rooms.push(room);
      connect(state, room, bank.above ? "south" : "north", `door.${room.id}`);
      mark(room);
      bank.x += definition.width;
      placed = true;
      break;
    }
    if (!placed) throw new Error(`Synthetic scale layout is full at ${definition.id}`);
  }
  for (const y of [8, 18, 20]) for (let x = 14; x <= 57 && state.rooms.length < 175; x++) hall(x, y);
  for (let y = 8; y <= 19 && state.rooms.length < 175; y++) for (let x = 33; x <= 37 && state.rooms.length < 175; x++) hall(x, y);
  if (state.rooms.length !== 175) throw new Error(`Synthetic owner-scale clinic has ${state.rooms.length} rooms`);
  const roster = { app: 19, glp1_np: 10, imaging_technician: 4, radiologist: 4, periop_nurse: 2,
    or_nurse: 2, surgeon: 2, executive: 1, receptionist: 1, laboratory_technician: 1, phlebotomist: 1, evs_worker: 1, pharmacist: 1 };
  for (const [role, count] of Object.entries(roster)) for (let index = 0; index < count; index++) {
    const roleId = `staff.${role}`;
    const id = `welfare.scale.${role}.${index}`;
    const operationId = `welfare.hire.${id}`;
    const next = gameReducer(state, { type: "HIRE_STAFF", operationId, employeeId: id, staffRoleDefinitionId: roleId }, context);
    const receipt = next.operationReceipts[operationId];
    if (receipt?.status === "applied") {
      state = next;
    } else {
      // The native reader supports grandfathered staff sharing approved art.
      // Preserve the real home/cap assignment and exercise the real codec.
      const template = state.employees.find(employee => employee.staffRoleDefinitionId === roleId);
      const arrival = getEmployeeArrival(state, roleId, id, context);
      const occupiedStills = new Set([...state.employees, ...(state.departingEmployees ?? [])].map(employee => employee.appearance.stillId));
      const roleCount = state.employees.filter(employee => employee.staffRoleDefinitionId === roleId).length;
      const hasCapacity = roleCount < getRoomStaffCapacity(state, roleId).capacity;
      if (!template || !arrival || !hasCapacity || selectStaffStillId(state.campaignSeed, id, roleId, undefined, occupiedStills)) {
        throw new Error(`Cannot populate ${roleId}: ${receipt?.message}`);
      }
      state.employees.push({ ...structuredClone(template), ...arrival, id, displayName: `Synthetic employee ${state.employees.length + 1}` });
    }
    const employee = member(state, id);
    const home = state.rooms.find(room => room.id === employee.homeRoomInstanceId)!;
    const point = employee.path.at(-1) ?? getRoomNavigationAnchor(home, getRoomDefinition(home.roomDefinitionId)!);
    employee.path = [point];
    employee.pathIndex = 0;
    employee.location = point;
    state.retailNextOpportunityTicks[`employee:${id}`] = never;
  }
  return native(legacySave(state, { tick: 10_199 }));
}
