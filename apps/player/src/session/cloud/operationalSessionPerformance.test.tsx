import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { performance as nodePerformance } from "node:perf_hooks";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { mkdirSync,writeFileSync } from "node:fs";
import { PROTOTYPE_DOMAIN_CONTEXT } from "@gamify-surgery/game-domain";
import { createDiagnosticWorkload } from "../../../../../tests/fixtures/diagnostic-workload";
import { cleanupPhoneTests } from "../../mobile/screenTestUtils";
import { operationalSessionFixture } from "./operationalSessionTestSupport";
import { nativeOperationalEngineTestPort } from "./operationalEngineNativeTestSupport";
import { mountOperationalController } from "./operationalControllerTestSupport";
import type { CloudGameSession } from "./gameSession";
import type { OperationalEnginePort } from "./operationalEngineClient";
import { deferred } from "./syncTestSupport";
import { assertPerformanceBudgets, ciTime as hostedTime, runPerformanceTest } from "../../../../../tests/support/performanceBudget";

afterEach(cleanupPhoneTests);

function captureDayEndCheckpoint(session: CloudGameSession) {
  let pending: Promise<boolean> | undefined;
  const checkpointNow = session.checkpointNow.bind(session);
  const observed = vi.spyOn(session, "checkpointNow").mockImplementation(reason => {
    const result = checkpointNow(reason);
    if (reason === "day-end") pending = result;
    return result;
  });
  return {
    get pending() { return pending; },
    async settle() {
      const checkpoint = pending;
      if (!checkpoint) return false;
      pending = undefined;
      await act(async () => {
        expect(await checkpoint).toBe(true);
        // The upload acknowledgement can enqueue another ordered rebase.
        await session.commandsSettled();
      });
      return true;
    },
    restore: () => observed.mockRestore(),
  };
}

function holdNativeCompaction() {
  const received = deferred();
  let armed = false, forward: (() => void) | undefined, tickRequests = 0;
  return {
    createPort(): OperationalEnginePort {
      const native = nativeOperationalEngineTestPort();
      const port: OperationalEnginePort = {
        onmessage: null, onerror: null, onmessageerror: null,
        postMessage(request) {
          if (request.kind === "command" && request.command.type === "ADVANCE_TICK") tickRequests++;
          native.postMessage(request);
        },
        terminate: () => native.terminate(),
      };
      native.onmessage = event => {
        if (armed && "kind" in event.data && event.data.kind === "compacted") {
          armed = false;
          forward = () => port.onmessage?.(event);
          received.resolve();
        } else port.onmessage?.(event);
      };
      native.onerror = event => port.onerror?.(event);
      native.onmessageerror = event => port.onmessageerror?.(event);
      return port;
    },
    get tickRequests() { return tickRequests; },
    arm() { armed = true; },
    received: received.promise,
    release() { armed = false; forward?.(); forward = undefined; },
  };
}

it("waits through a genuine held day-end compaction before sampling the next pulse", async () => {
  const held = holdNativeCompaction(), allowCheckpoint = deferred();
  const f = await operationalSessionFixture({ createPort: held.createPort }, createDiagnosticWorkload().state);
  const dayEnd = captureDayEndCheckpoint(f.session);
  const checkpoint = f.coordinator.checkpoint.bind(f.coordinator);
  const checkpointGate = vi.spyOn(f.coordinator, "checkpoint").mockImplementation(async reason => {
    if (reason === "day-end") await allowCheckpoint.promise;
    return checkpoint(reason);
  });
  try {
    const controller = await mountOperationalController(f.session, f.scope.accountId);
    await controller.action(s => s.setSimulationSpeed(1));
    const { dayStartHour, dayEndHour } = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.clock;
    const dayMinutes = (dayEndHour - dayStartHour) * 60;
    const boundary = (Math.floor(f.session.state.facilityTick / dayMinutes) + 1) * dayMinutes;
    while (f.session.state.facilityTick < boundary) {
      const tick = f.session.state.facilityTick;
      await controller.tick(1);
      expect(f.session.state.facilityTick).toBe(tick+1);
    }
    const completion = dayEnd.pending;
    expect(completion).toBeDefined();
    const revision = f.coordinator.confirmedRevision;
    // Make the old durability check finish before the real checkpoint can
    // enqueue its ordered compaction, then hold the worker's genuine reply.
    expect(await f.session.durable()).toBe(true);
    held.arm();
    allowCheckpoint.resolve();
    await Promise.race([held.received, completion!.then(() => { throw new Error("Day-end checkpoint completed without compaction"); })]);
    expect(f.session.commandPending).toBe(true);

    const sent = held.tickRequests;
    const admission = vi.spyOn(f.session, "advanceClock");
    try {
      await act(async () => { controller.pulse(1); await immediate(); });
      expect(admission).toHaveBeenCalledTimes(1);
      expect(await admission.mock.results[0]!.value).toBeNull();
      expect(held.tickRequests).toBe(sent);
      expect(f.session.state.facilityTick).toBe(boundary);
    } finally { admission.mockRestore(); }

    const sample = (async () => {
      await dayEnd.settle();
      await controller.tick(1);
      expect(f.session.state.facilityTick).toBe(boundary+1);
    })();
    // Let an unguarded sampler reach admission while the reply is still held.
    await immediate();
    held.release();
    await sample;
    expect(held.tickRequests).toBe(sent+1);
    expect(f.coordinator.confirmedRevision).not.toBe(revision);
  } finally {
    allowCheckpoint.resolve();
    held.release();
    try { await dayEnd.settle(); }
    finally {
      checkpointGate.mockRestore();
      dayEnd.restore();
      await cleanupPhoneTests();
      f.session.dispose();
      f.coordinator.dispose();
    }
  }
}, hostedTime(15_000));

it("keeps the actual account session/controller/view below 16ms at 1x/2x/4x on the large public clinic",()=>runPerformanceTest(async()=>{
  const fixture=createDiagnosticWorkload(), f=await operationalSessionFixture({createPort:nativeOperationalEngineTestPort},fixture.state);
  const dayEnd = captureDayEndCheckpoint(f.session);
  const metrics:{speed:number;mainMs:number;viewMs:number;wallMs:number}[]=[];
  try {
    for(let i=0;i<170;i++){
      expect(await f.session.executeAsync({type:"SET_SIMULATION_SPEED",speed:i%2?2:4,operationId:`integrated.public.tail.${i}`},PROTOTYPE_DOMAIN_CONTEXT)).not.toBeNull();
      if(i%16===0)expect(await f.session.durable()).toBe(true);
    }
    expect(await f.session.durable()).toBe(true);expect(await f.session.prepareRecoveryCopy()).toBe(true);
    const controller=await mountOperationalController(f.session,f.scope.accountId);
    for(const speed of [1,2,4] as const){
      if(speed===2)await controller.action(s=>s.openPatient(fixture.chartId));
      if(speed===4)await controller.action(s=>s.closeChart());
      await controller.action(s=>s.setSimulationSpeed(speed));if(f.session.state.paused)await controller.action(s=>s.togglePause());
      let next=performance.now()+1000/speed;
      for(let i=0;i<12;i++){
        // Sample an unpressured admitted pulse. Busy-journal pulse skipping is
        // tested separately; it is not a simulation command to time here.
        expect(await f.session.durable()).toBe(true);
        const wait=next-performance.now();if(wait>0)await delay(wait);next+=1000/speed;
        controller.reset();await immediate();const utilization=nodePerformance.eventLoopUtilization(),at=performance.now(),tick=f.session.state.facilityTick;
        await controller.tick(speed);await immediate();
        metrics.push({speed,mainMs:nodePerformance.eventLoopUtilization(utilization).active,viewMs:controller.viewMs,wallMs:performance.now()-at});
        expect(f.session.state.facilityTick).toBe(tick+1);
        // Finish checkpoint work outside the measured pulse and start a fresh interval.
        if (await dayEnd.settle()) next = performance.now() + 1000 / speed;
      }
    }
    expect(await f.session.durable()).toBe(true);
    if(process.env.OPERATIONAL_SESSION_MEASUREMENT==="1"){
      const folder=new URL("../../../../../.local-dev/evidence-tick-20261104/",import.meta.url);mkdirSync(folder,{recursive:true});
      writeFileSync(new URL("public-session.json",folder),JSON.stringify({tailCommands:170,metrics},null,2));
    }
    assertPerformanceBudgets([...[1,2,4].map(speed=>({label:`${speed}x complete main active time`,actualMs:Math.max(...metrics.filter(r=>r.speed===speed).map(r=>r.mainMs)),limitMs:hostedTime(16)})),
      {label:"chart/overview projection main CPU",actualMs:Math.max(...metrics.map(r=>r.viewMs)),limitMs:hostedTime(50)}]);
    console.info("Integrated account tick main maxima",JSON.stringify([1,2,4].map(speed=>({speed,maxMs:Math.max(...metrics.filter(r=>r.speed===speed).map(r=>r.mainMs))}))));
  }finally{dayEnd.restore();await cleanupPhoneTests();f.session.dispose();}
}),hostedTime(120000));
