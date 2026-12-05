// Preloaded only by the Vitest worker probe. Keep the native worker entry,
// transport, and project implementation; observe calls including local calls
// between the two builders in alertsEventsViewModel.
import "../../../../../tools/economy-audit/source-loader.mjs";
import { registerHooks } from "node:module";
import { workerData } from "node:worker_threads";

const { buffer, roles, slots } = workerData.playerViewTickProbe;
const counts = new Int32Array(buffer);
const roleSlots = new Map(roles.map((role, index) => [role, slots.firstRole + index]));
let projecting = false;

globalThis.__playerViewTickProbe = (kind, role) => {
  if (!projecting) return;
  const slot = kind === "capacity" ? roleSlots.get(role) : slots[kind];
  if (slot === undefined) throw new Error("Unrecognized player-view work counter");
  Atomics.add(counts, slot, 1);
};

const targets = new Map([
  [new URL("../../../../../packages/game-domain/src/room-staff-capacity.ts", import.meta.url).href, [
    ["getRoomStaffCapacity", '"capacity", arguments[1]'],
  ]],
  [new URL("../alertsEventsViewModel.ts", import.meta.url).href, [
    ["createNeedsYouView", '"needsYou"'],
    ["createClinicFeedView", '"feed"'],
  ]],
]);

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    const entries = targets.get(url);
    if (!entries) return loaded;
    let source = String(loaded.source);
    for (const [name, args] of entries) {
      const entry = new RegExp(`\\bfunction ${name}\\s*\\([\\s\\S]*?\\)\\s*\\{`);
      if (!entry.test(source)) throw new Error(`Player-view probe could not find ${name}`);
      source = source.replace(entry, `$&\n  globalThis.__playerViewTickProbe(${args});`);
    }
    return { ...loaded, source };
  },
});

const { OperationalViewReuse } = await import("./operationalViewReuse.ts");
const project = OperationalViewReuse.prototype.project;
let lastStaffOptions;
let lastStaffRoles;

OperationalViewReuse.prototype.project = function (...args) {
  Atomics.add(counts, slots.projections, 1);
  projecting = true;
  const realNow = Date.now;
  Date.now = () => args[2];
  try {
    const view = project.apply(this, args);
    // Hiring is currently built inline. Observe list replacement here, before
    // the worker's diff could hide it by sharing the prior client-side list.
    if (view.staffOptions !== lastStaffOptions) Atomics.add(counts, slots.staffOptions, 1);
    if (view.staffRoles !== lastStaffRoles) Atomics.add(counts, slots.staffRoles, 1);
    lastStaffOptions = view.staffOptions;
    lastStaffRoles = view.staffRoles;

    const retained = this.retainedViewSectionEntriesForTest?.();
    if (retained) {
      const sizes = Object.values(retained);
      const sections = ["staffOptions", "staffRoles", "messages", "needsYou"];
      if (sections.some(section => !Object.hasOwn(retained, section)) ||
          sizes.some(size => !Number.isSafeInteger(size) || size < 0)) {
        throw new Error("Invalid player-view retained-entry census");
      }
      Atomics.store(counts, slots.retained, Math.max(...sizes));
    }
    return view;
  } finally {
    Date.now = realNow;
    projecting = false;
  }
};
