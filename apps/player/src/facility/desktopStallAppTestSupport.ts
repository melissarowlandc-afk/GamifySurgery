import { mountDesktopClinic } from "./desktopLagAppFixture";
import { createHash } from "node:crypto";
import { afterEach, vi } from "vitest";
import { serializeGameState, type GameCommand, type GameState } from "@gamify-surgery/game-domain";
import { NavigationByteCache } from "../../../../node_modules/@gamify-surgery/game-domain/src/facilityNavigation";
import * as spatial from "../../../../node_modules/@gamify-surgery/game-domain/src/spatial";
import { StaffPanel } from "../ui/StaffPanel";
import * as projection from "../session/viewModels";
import type { OperationalEnginePort } from "../session/cloud/operationalEngineClient";
import type { OperationalEngineReply, OperationalEngineRequest } from "../session/cloud/operationalEngineProtocol";

interface Fiber {
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
  flags: number;
  type: unknown;
  memoizedProps: unknown;
}

const commitObservers = vi.hoisted(() => {
  const observers = new Set<(root: Fiber) => void>();
  vi.stubGlobal("__REACT_DEVTOOLS_GLOBAL_HOOK__", {
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberRoot(_renderer: number, root: { current: Fiber }) {
      for (const observe of observers) observe(root.current);
    },
  });
  return observers;
});

const worker = vi.hoisted(() => ({
  requests: [] as OperationalEngineRequest[], replies: [] as OperationalEngineReply[],
  hold: undefined as GameCommand["type"] | undefined, release: undefined as (() => void) | undefined,
}));

vi.mock("../session/cloud/operationalSessionTestSupport", async importOriginal => {
  const real = await importOriginal<typeof import("../session/cloud/operationalSessionTestSupport")>();
  const { nativeOperationalEngineTestPort } = await import("../session/cloud/operationalEngineNativeTestSupport");
  // The published Play view and all reducer/projection work come from a
  // dedicated isolate. The test wraps transport without sharing caches.
  function createPort(): OperationalEnginePort {
    const native = nativeOperationalEngineTestPort();
    const port: OperationalEnginePort = { onmessage: null, onerror: null, onmessageerror: null,
      terminate: () => native.terminate(), postMessage(request) {
        worker.requests.push(request);
        if (request.kind === "command" && request.command.type === worker.hold) {
          worker.release = () => native.postMessage(request);
        } else native.postMessage(request);
      } };
    native.onmessage = event => {
      if ("kind" in event.data) worker.replies.push(event.data);
      port.onmessage?.(event);
    };
    native.onerror = event => port.onerror?.(event);
    native.onmessageerror = event => port.onmessageerror?.(event);
    return port;
  }
  return { ...real, operationalSessionFixture: (options: Parameters<typeof real.operationalSessionFixture>[0], state: GameState) =>
    real.operationalSessionFixture({ ...options, createPort }, state) };
});

afterEach(() => {
  commitObservers.clear();
  worker.requests.length = worker.replies.length = 0;
  worker.hold = worker.release = undefined;
});

export const workerRequests = () => worker.requests;
export const workerReplies = () => worker.replies;
export function holdWorkerCommand(command: GameCommand["type"]) {
  worker.hold = command;
  return () => {
    if (!worker.release) throw Error(`The worker never received ${command}`);
    const send = worker.release;
    worker.hold = worker.release = undefined;
    send();
  };
}

export async function mountStallClinic(state: GameState) {
  let sequence = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`);
  vi.stubGlobal("fetch", () => { throw Error("The desktop stall fixture is offline"); });
  const app = await mountDesktopClinic(state);
  await app.action(() => {}); // Flush the opening baseline before counting action writes.
  return app;
}

export function fingerprint(text: string) {
  return { bytes: Buffer.byteLength(text), sha: createHash("sha256").update(text).digest("hex") };
}

export const saveFingerprint = (state: GameState) => fingerprint(serializeGameState(state));

export function observeBuildWork(savedDoors: GameState["doors"]) {
  const doorIds = new Set(savedDoors.map(door => door.id));
  // Access validation calls the placement validator within its own module.
  // The imported threshold proof measures real work from both callers.
  const proof = vi.spyOn(spatial, "isRoomDoorThresholdProofNavigable");
  const cache = vi.spyOn(NavigationByteCache.prototype, "set");
  const broad = vi.spyOn(projection, "createPrototypePlayerView");
  let commits = 0;
  commitObservers.add(() => { commits++; });
  return () => {
    const ids = proof.mock.calls.flatMap(([door]) => doorIds.has(door.id) ? [door.id] : []);
    // Layout assembly submits occupancy once. Route, overlay and blocked-mask
    // entries in the same byte cache do not carry room occupancy.
    const layouts = cache.mock.calls.filter(([, value]) => typeof value === "object" && value !== null && "roomsAt" in value).length;
    const result = { savedThresholdProofs: ids.length, distinctSavedDoors: new Set(ids).size, layouts,
      broadProjections: broad.mock.calls.length, commits };
    proof.mockClear();
    cache.mockClear();
    broad.mockClear();
    commits = 0;
    return result;
  };
}

export function observeRosterCommits() {
  // Resolve the render type without replacing the component or changing how
  // React reconciles it. Simple memo components expose their inner type.
  let rosterType: unknown = StaffPanel;
  while (rosterType && typeof rosterType === "object" && "type" in rosterType) rosterType = rosterType.type;
  function findRoster(node: Fiber | null): Fiber | undefined {
    if (!node) return;
    return node.type === rosterType ? node : findRoster(node.child) ?? findRoster(node.sibling);
  }
  const commits: Array<{ phase: "mount" | "update"; data: string }> = [];
  let previous: Fiber | undefined;
  commitObservers.add(root => {
    const roster = findRoster(root);
    // React 19's PerformedWork bit excludes a bailed-out child of a root
    // commit. Identity excludes a child pointer reused from the prior tree.
    if (roster && roster !== previous && (roster.flags & 1) !== 0) {
      const { roles, staffTraining } = roster.memoizedProps as { roles: unknown; staffTraining: unknown };
      commits.push({ phase: roster.alternate ? "update" : "mount", data: JSON.stringify([roles, staffTraining]) });
    }
    previous = roster;
  });
  return () => commits.splice(0);
}
