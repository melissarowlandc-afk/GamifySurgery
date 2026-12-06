import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getDoorCells, PROTOTYPE_DOMAIN_CONTEXT, type EmployeeState, type GameState } from "../src";
import * as consults from "../src/clinic-consults";
import { getRadiologistReadingStation } from "../src/reading-stations";
import * as spatial from "../src/spatial";
import * as staff from "../src/staff";
import {
  advanceMinute, CLEARED_TILE, DISPLACED_STAFF, DISPLACED_START, EDITS, editClinic,
  employeeById, fingerprintMinutes, MEASURED_TICKS, primeEdit, ROTATED_ROOM,
  ROTATED_STAFF, roomById, SALE_TILE, SHARED_DOOR, SHARED_ROOM, SHARED_STAFF,
  SOLD_ROOM, tilesFor, warmClinic,
} from "./staff-movement-bounds.fixture";

// The command-built input, before staffed ticks, selects the matching base.
// Both bases preserve the same movement, receipts, events and FSRS bytes.
const OPENINGS = {
  "release 56": "cdd2ae9e47f2fd017fe286f22eb67ec4cf00f998093a15ed621844f7a148a9ac",
  "shared tree": "0e2d5398c5d9686fe35e871d2ec3ee829e8de5cd4b3aa99e82f3f2d4a2e89c9c",
} as const;
type Base = keyof typeof OPENINGS;
const FSRS_SHA256 = "216690a76002b47b8234a385c1f93dd96c9ad1f7506146cd5d400ffde8917948";
const BASE_FINGERPRINTS = {
  steady: {
    movement: "7422c14328cdae261e5a5a23255b9ef0b8ddcfcbfcb598a9f6714a638131ccd0",
    receiptsAndEvents: "2d571114cbee7bc931ec93bd5cc10b0be82000a2cc095fbc91fb2f6bc6f9bd7b",
    format3State: {
      "release 56": "8508956e17e3ce3b3a6108453b822200146ffe7cca5d61c4f74bfc827f9e4c33",
      "shared tree": "cbefc705a80ffed2d99472478ec13a00baa47548a011cc210b00beb8866f372e",
    },
  },
  "door removal": {
    movement: "961f4d25d2a9baddf1a40f0e4b15a02275e24d670f158e0273849c110571ac01",
    receiptsAndEvents: "c9c1ca503ec2bf9af077ec40addf00115b3015703e316bddc29011032017f86d",
    format3State: {
      "release 56": "0a9450c28a2b9881c43d7b1cc5079a6580b95754b26bf529e362703fc815122d",
      "shared tree": "704eb93e80613e560e219d9b9034e39c76bd4cf612b812c843c5abe910e5d0f1",
    },
  },
  "room move": {
    movement: "e62390c2f7ce0523960ef3acc8e2a4bed8284f04f61f8ed62d8a9aad91816087",
    receiptsAndEvents: "9ffc44325f522ef24f3a6d110d9d67828603f74df10b55ab56b0a6cc795176f7",
    format3State: {
      "release 56": "f1cf01346ede1699fdf18ea0abc2724ed1556aaf69bba501b8ce52d2919fcac5",
      "shared tree": "0197b299ae2edc1bcd20f508d7d8edc1d950ee7cf770ddb02542e84ace2de578",
    },
  },
  "room rotation": {
    movement: "700f347685f2e61c00de46baced2e0901a06f439fd92c2a1fccea2f851c375b3",
    receiptsAndEvents: "eed285a04d55b805ec46cecb6216e66104251213254954805aaa0d895b923dbc",
    format3State: {
      "release 56": "fd11a9d67d8f2a3afdf9d0040639557185b3984c3455b59a3f1d5d2d5be4f8e3",
      "shared tree": "138403cdc91b859a59505a709faf2bead15d09c37dd4ba35c38e1ee491a055ed",
    },
  },
  "room sale": {
    movement: "5abb84d123af78b8ee4999b034abc9a0ac51e203f24d1fcec742563b7a9da225",
    receiptsAndEvents: "3b83ae3c9daa7911ed94b01de36aa9e90eec0f649ed2e53dec56e79f20987bc9",
    format3State: {
      "release 56": "f3b866d50ec76f438c4aaffe44e4f8562e25e1625a2d3b13c5fee5fcccb30bf0",
      "shared tree": "6269c2af33a701f4da2f14e5aedd47cd4c3ca0fc1dd2d3c9edf5d468a6388e65",
    },
  },
} as const;

function fingerprintFor(base: Base, scenario: keyof typeof BASE_FINGERPRINTS) {
  const { movement, receiptsAndEvents, format3State } = BASE_FINGERPRINTS[scenario];
  return { movement, receiptsAndEvents, format3State: format3State[base], fsrs: FSRS_SHA256 };
}

function navigable(state: GameState, id: string) {
  const { room, definition } = tilesFor(state, id);
  return spatial.getRoomNavigableTiles(room, definition, state.doors);
}

describe("staff movement in a busy clinic at 4x", () => {
  let opening: GameState;
  let base: Base;

  beforeAll(() => {
    const { state, openingSha256 } = warmClinic();
    opening = state;
    const match = (Object.keys(OPENINGS) as Base[]).find((version) => OPENINGS[version] === openingSha256);
    if (!match) throw new Error(`Unrecognized command-built clinic fingerprint ${openingSha256}`);
    base = match;

    expect(state.simulationSpeed).toBe(4);
    expect(state.reviewIntents).toHaveLength(1);
    expect(roomById(state, ROTATED_ROOM).orientation).toBe(270);
    expect(employeeById(state, ROTATED_STAFF).location).toEqual({ x: 15, y: 26 });
    expect(navigable(state, ROTATED_ROOM)).toContainEqual(employeeById(state, ROTATED_STAFF).location);
    expect(navigable(state, SHARED_ROOM)).toContainEqual(CLEARED_TILE);
    expect(employeeById(state, SHARED_STAFF).location).toEqual(CLEARED_TILE);
    const reader = employeeById(state, "staff.reader");
    expect(reader.location).toEqual(getRadiologistReadingStation(state, reader, PROTOTYPE_DOMAIN_CONTEXT)?.location);
    expect(navigable(state, "reading")).not.toContainEqual(reader.location);
    const imaging = employeeById(state, "staff.imaging");
    expect(imaging.homeRoomInstanceId).toBe("ultrasound");
    expect(navigable(state, "ultrasound")).toContainEqual(imaging.location);
    expect(employeeById(state, DISPLACED_STAFF).location).toEqual(DISPLACED_START);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("materializes zero room tile arrays for footprints outside the standing employee", () => {
    const move = staff.advanceEmployeeMovement;
    const waitsForSeat = consults.clinicEmployeeWaitsForSeat;
    const tiles = spatial.getRoomNavigableTiles;
    let moving: GameState | undefined;
    let standing: EmployeeState | undefined;
    let passes = 0;
    let outside = 0;
    const byTick: number[] = [];

    vi.spyOn(staff, "advanceEmployeeMovement").mockImplementation((state, context) => {
      moving = state;
      passes++;
      try {
        return move(state, context);
      } finally {
        moving = standing = undefined;
      }
    });
    // Attribute tile work to the live actor using the existing consult read
    // at employee entry. Tiles built before the loop may serve any employee.
    vi.spyOn(consults, "clinicEmployeeWaitsForSeat").mockImplementation((state, employee) => {
      if (state === moving) standing = employee;
      return waitsForSeat(state, employee);
    });
    vi.spyOn(spatial, "getRoomNavigableTiles").mockImplementation((...args) => {
      if (moving) {
        const footprint = spatial.getOccupiedTiles(args[0], args[1]);
        const possibleStaff = standing ? [standing] : moving.employees;
        const containsStaff = possibleStaff.some(({ location }) =>
          footprint.some((point) => point.x === location.x && point.y === location.y));
        if (!containsStaff) outside++;
      }
      return tiles(...args);
    });

    let state = structuredClone(opening);
    for (let minute = 0; minute < MEASURED_TICKS; minute++) {
      outside = 0;
      state = advanceMinute(state);
      byTick.push(outside);
    }
    expect(passes).toBe(MEASURED_TICKS);
    const total = byTick.reduce((sum, count) => sum + count, 0);
    expect(total, `${total} outside-footprint tile builds over ${passes} accepted ticks, ` +
      `${Math.min(...byTick)}–${Math.max(...byTick)} per tick`).toBe(0);
  });

  it("matches the frozen movement, receipts, events, format-3 state and FSRS across 60 ticks", () => {
    let workingTicks = 0;
    const fingerprint = fingerprintMinutes(opening, MEASURED_TICKS, (state) => {
      if (state.serviceOperations.some((operation) => operation.status === "in_service" &&
          operation.reservedEmployeeIds.includes("staff.collection"))) workingTicks++;
      if (state.facilityTick !== opening.facilityTick + 1) return;
      const displaced = employeeById(state, DISPLACED_STAFF);
      expect(displaced.location).toEqual(DISPLACED_START);
      expect(displaced.pathIndex).toBe(0);
      expect(displaced.path[0]).toEqual(DISPLACED_START);
      expect(displaced.path.at(-1)).toEqual({ x: 53, y: 26 });
    });
    expect(workingTicks).toBeGreaterThan(0);
    expect(fingerprint).toEqual(fingerprintFor(base, "steady"));
  });

  it.each(EDITS)("matches the first tick after %s", (edit) => {
    const primed = primeEdit(opening, edit);
    const edited = editClinic(primed, edit);
    expect(edited.facilityTick).toBe(primed.facilityTick);
    switch (edit) {
      case "door removal":
        expect(edited.doors.some(({ id }) => id === SHARED_DOOR)).toBe(false);
        expect(navigable(edited, SHARED_ROOM)).not.toContainEqual(CLEARED_TILE);
        break;
      case "room move":
        expect(roomById(edited, ROTATED_ROOM)).toMatchObject({ x: 32, y: 24, orientation: 270 });
        expect(employeeById(edited, ROTATED_STAFF).location).toEqual({ x: 32, y: 26 });
        break;
      case "room rotation": {
        expect(roomById(edited, ROTATED_ROOM)).toMatchObject({ x: 15, y: 24, orientation: 0 });
        expect(employeeById(edited, ROTATED_STAFF).location).toEqual({ x: 17, y: 24 });
        const { room, definition } = tilesFor(edited, ROTATED_ROOM);
        const expectedDoors = [
          { id: "door.exam.rotated.west", side: "north", offset: 2, inside: { x: 17, y: 24 } },
          { id: "door.exam.rotated.west.lower", side: "north", offset: 0, inside: { x: 15, y: 24 } },
        ];
        const positions = expectedDoors.map(({ id }) => {
          const door = edited.doors.find(row => row.id === id);
          return door && { id, side: door.side, offset: door.offset, inside: getDoorCells(door, room, definition)?.inside };
        });
        expect(positions).toEqual(expectedDoors);
        break;
      }
      case "room sale":
        expect(edited.rooms.some(({ id }) => id === SOLD_ROOM)).toBe(false);
        expect(employeeById(edited, DISPLACED_STAFF).location).toEqual(SALE_TILE);
        break;
    }
    expect(fingerprintMinutes(edited, 1)).toEqual(fingerprintFor(base, edit));
  });
});
