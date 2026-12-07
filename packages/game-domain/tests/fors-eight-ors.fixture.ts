import {
  createInitialGameState, gameReducer, getRoomDefinition, getRoomNavigationAnchor,
  PROTOTYPE_DOMAIN_CONTEXT as context, type DomainContext, type GameCommand, type GameState, type GridPoint,
} from "@gamify-surgery/game-domain";

export const operatingRoom = "room.ambulatory_or";
export const periopRoom = "room.periop_recovery";
export const orNurse = "staff.or_nurse";
export const periopNurse = "staff.periop_nurse";
export const surgeon = "staff.surgeon";
export const routineOr = "income.ambulatory_operation";
export const ors = (state: GameState) => state.rooms.filter(room => room.roomDefinitionId === operatingRoom);
export const recoveryRooms = (state: GameState) => state.rooms.filter(room => room.roomDefinitionId === periopRoom);
export const roster = (state: GameState, role: string) => state.employees.filter(employee => employee.staffRoleDefinitionId === role);

const corridorY = 18;
export const orSites = [32, 37, 27, 42, 22, 47, 17, 52, 57].map(x => ({ x, y: corridorY - 4 }));
export const orDoor = { side: "south", offset: 1 } as const;
export const fifthPeriopSite = { x: 54, y: corridorY + 1 };
const quiet = Number.MAX_SAFE_INTEGER;
const frontDeskId = "room.instance.founder_desk";

type Intent = { [K in GameCommand["type"]]: Omit<Extract<GameCommand, { type: K }>, "operationId"> }[GameCommand["type"]];
type Opening = Pick<Extract<Intent, { type: "PLACE_DOOR" }>, "side" | "offset">;

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export class ForsClinic {
  private sequence = 0;

  constructor(public state: GameState, private readonly label: string) {}

  command(intent: Intent, rules = context) {
    const operationId = `fors.${this.label}.${this.sequence++}`;
    this.state = gameReducer(this.state, { ...intent, operationId } as GameCommand, rules);
    return this.state.operationReceipts[operationId];
  }

  apply(intent: Intent, rules = context) {
    const receipt = this.command(intent, rules);
    check(receipt?.status === "applied", `${intent.type}: ${receipt?.message}`);
  }

  connect(roomId: string, opening: Opening) {
    this.apply({ type: "PLACE_DOOR", roomId, doorId: `${roomId}.${opening.side}.${opening.offset}`, ...opening });
  }

  build(id: string, definition: string, point: GridPoint, opening?: Opening) {
    this.apply({ type: "PLACE_ROOM", roomId: id, roomDefinitionId: definition, ...point });
    if (opening) this.connect(id, opening);
  }

  hire(role: string, ordinal: number) {
    return this.command({ type: "HIRE_STAFF", staffRoleDefinitionId: role, employeeId: `fors.${role}.${ordinal}` });
  }

  tick() {
    this.apply({ type: "ADVANCE_TICK", advancedAtRealMs: this.state.createdAtRealMs });
  }
}

export function operatingRoomPlacement(index: number, point = orSites[index]!) {
  return { type: "PLACE_ROOM", roomDefinitionId: operatingRoom, roomId: `fors.or.${index + 1}`, ...point } as const;
}

export function surgicalWing({ level = 5, periops = 4, offices = false, oneBed = false } = {}) {
  const state = createInitialGameState(context, { campaignId: "campaign.fors.synthetic", campaignSeed: "fors.synthetic", createdAtRealMs: 0 });
  Object.assign(state, {
    facilityLevel: level, cash: 100_000, cashCents: 10_000_000, paused: true,
    encounters: {}, attendedEncounterId: null, openChartEncounterId: null, serviceAppointmentsEnabled: false,
    nextRoutineArrivalTick: quiet, nextFinancialPostingTick: quiet, nextEmployeeDiscussionTick: quiet,
    nextExternalRetailOpportunityTick: quiet,
  });
  const clinic = new ForsClinic(state, "build");
  const hallway = (x: number, y: number) => clinic.build(`fors.hall.${x}.${y}`, "room.hallway", { x, y });
  for (let x = 16; x <= 62; x++) hallway(x, corridorY);
  for (let y = corridorY + 1; y <= 27; y++) hallway(35, y);
  clinic.connect(frontDeskId, { side: "north", offset: 2 });
  clinic.build("fors.exam", "room.examination", { x: 32, y: 25 }, { side: "east", offset: 0 });
  clinic.build("fors.wait", "room.waiting", { x: 36, y: 25 }, { side: "west", offset: 1 });
  for (const [i, x] of [28, 40, 22, 46].slice(0, periops).entries()) {
    clinic.build(`fors.periop.${i + 1}`, periopRoom, { x, y: corridorY + 1 }, { side: "north", offset: 1 });
  }
  if (offices) {
    for (const [i, point] of [{ x: 36, y: 19 }, { x: 38, y: 19 }, { x: 36, y: 21 }, { x: 36, y: 23 }].entries()) {
      clinic.build(`fors.office.${i + 1}`, "room.surgeon_office", point, { side: i < 2 ? "north" : "west", offset: 0 });
    }
  }
  if (oneBed) {
    check(periops === 1, "The one-bed control uses the perimeter of one Peri-op room.");
    for (let y = 19; y <= 24; y++) { hallway(27, y); hallway(34, y); }
    for (let x = 27; x <= 30; x++) hallway(x, 25);
    // Seven normal door openings put their seven authored beds out of use.
    for (const side of ["north", "west", "east", "south"] as const) {
      for (const offset of side === "south" ? [2] : [2, 3]) clinic.connect("fors.periop.1", { side, offset });
    }
  }
  return clinic;
}

// Supply an already-built clinic to the scheduling, hiring and presentation
// tests so the released placement gate cannot prevent their preconditions.
const fixturePlacementRules: DomainContext = {
  ...context,
  balanceRelease: { ...context.balanceRelease, facility: { ...context.balanceRelease.facility,
    roomDefinitions: context.balanceRelease.facility.roomDefinitions.map(definition =>
      definition.id === operatingRoom ? { ...definition, maximumInstances: orSites.length } : definition),
  } },
};

export function seedOperatingRooms(clinic: ForsClinic, count: number) {
  for (let i = 0; i < count; i++) {
    const placement = operatingRoomPlacement(i);
    clinic.apply(placement, fixturePlacementRules);
    clinic.connect(placement.roomId, orDoor);
  }
  return clinic;
}

export function hireStaff(clinic: ForsClinic, role: string, count: number) {
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const receipt = clinic.hire(role, ordinal);
    check(receipt?.status === "applied", `${role} hire ${ordinal}: ${receipt?.message}`);
  }
}

export function staffedSurgicalWing(oneBed = false) {
  const clinic = seedOperatingRooms(surgicalWing({ offices: true, periops: oneBed ? 1 : 4, oneBed }), 8);
  hireStaff(clinic, periopNurse, oneBed ? 2 : 8);
  hireStaff(clinic, surgeon, 7);
  hireStaff(clinic, orNurse, 6);
  // These two fitted posts are checkpoint inputs for the care tests. All
  // arrivals, assignments to work and care clocks still come from real ticks.
  const template = roster(clinic.state, orNurse)[0]!;
  const homes = new Set(roster(clinic.state, orNurse).map(employee => employee.homeRoomInstanceId));
  for (const room of ors(clinic.state).filter(candidate => !homes.has(candidate.id))) {
    const location = getRoomNavigationAnchor(room, getRoomDefinition(operatingRoom)!, "staff");
    clinic.state.employees.push({ ...structuredClone(template), id: `fors.cover.${room.id}`, displayName: `Assigned Nurse ${room.id}`,
      homeRoomInstanceId: room.id, location, path: [location], pathIndex: 0 });
  }
  return clinic;
}
