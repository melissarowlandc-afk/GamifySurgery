import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { getConceptReviewCount, getEmployeeEffectiveMorale, getOperatingExpensePerFacilityHour,
  type GameCommand, type GameState } from "@gamify-surgery/game-domain";
import { advance, apply, context, day, earnReview, expectedHourlyPay, hire, legacySave, member, native,
  openingPayInterval, ownerScaleClinic, person, quietClinic, roleOf, syntheticName, until, wage, wing } from "../../../../packages/game-domain/tests/staff-welfare.fixture";
import { MobileEmployees } from "../mobile/manage/MobileEmployees";
import { StaffPanel } from "../ui/StaffPanel";
import { createPrototypePlayerView } from "./viewModels";
import { operationalSessionFixture } from "./cloud/operationalSessionTestSupport";
import { prepareJournal } from "./cloud/journalCodec";
import { cloudCampaignStorageKey } from "./accountStorageKey";
import { encodeCloudSnapshot, loadCloudSnapshot } from "./cloud/snapshotCodec";
import { LOCAL_COMMIT_MS, LOCAL_TICK_COMMIT_MS } from "./localJournal";
import type { CloudCampaignMetadata } from "./cloud/codec";

const noop = () => {};
const receptionist = "staff.receptionist";
const support = "staff.evs_worker";
const layouts = ["desktop", "phone"] as const;
const textOf = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const money = /\$\s*(\d[\d,]*(?:\.\d{1,2})?)/g;
const amounts = (text: string) => [...text.matchAll(money)].map(match => Number(match[1]!.replaceAll(",", "")));
const quoteLabel = /\b(?:expect(?:ed|ation)?|fair|target|market|benchmark|recommended)\s*(?:(?:hourly|base|rate|salary|pay|wage)\s*)*[^\w$]{0,12}(\$\s*\d[\d,]*(?:\.\d{1,2})?)/i;
const quote = (markup: string) => amounts(textOf(markup).match(quoteLabel)?.[1] ?? "")[0];
const enabledRaise = (markup: string, salary: number) =>
  (markup.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).some(button =>
    !/\b(?:disabled|aria-disabled="true")(?:[ =>]|$)/.test(button.split(">")[0]!) &&
    /\b(?:raise|increase|adjust|review|pay)\b/i.test(button) && amounts(textOf(button)).includes(salary));
const toCents = (dollars: number) => Math.round(dollars * 100) / 100;

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function renderRoster(state: GameState, layout: typeof layouts[number], id = person) {
  const view = createPrototypePlayerView(state, null, false, null);
  const employee = member(state, id);
  const highlighted = { highlightedRoleId: employee.staffRoleDefinitionId, highlightedEmployeeId: id };
  const markup = layout === "desktop"
    ? renderToStaticMarkup(<StaffPanel roles={view.staffRoles} {...highlighted}
      onHire={noop} onDecreaseSalary={noop} onIncreaseSalary={noop} onFire={noop} />)
    : renderToStaticMarkup(<MobileEmployees staffRoles={view.staffRoles} staffTraining={view.staffTraining}
      facility={view.facility} ownedRooms={view.ownedRooms} needsYou={view.needsYou} {...highlighted}
      onHireStaff={noop} onDecreaseEmployeeSalary={noop} onIncreaseEmployeeSalary={noop}
      onFireEmployee={noop} onTrainEmployee={noop} onPraiseEmployee={noop} />);
  return (markup.match(/<article\b[^>]*>[\s\S]*?<\/article>/g) ?? [])
    .find(card => card.split(">")[0]!.includes('data-employee-id="' + id + '"')) ?? "";
}

function cutClinic(label: string) {
  const hired = hire(quietClinic(label), receptionist, person, syntheticName);
  const role = roleOf(hired);
  const penalty = (role.salaryPerExpenseInterval - role.minimumSalaryPerExpenseInterval) /
    role.salaryAdjustmentStep * role.moralePerSalaryStep;
  const opening = native(legacySave(hired, { tick: 39, moods: { [person]: 55 + penalty } }));
  return { opening, role, target: role.salaryPerExpenseInterval + role.salaryAdjustmentStep };
}

it("shows the numeric expectation, manual cost and one routed notice on Staff and Employees", () => {
  const { opening, role, target } = cutClinic("display");
  const state = wage(opening, role.minimumSalaryPerExpenseInterval);
  const continued = advance(native(state));
  const notices = (current: GameState) => createPrototypePlayerView(current, null, false, null).messages
    .filter(row => row.targetType === "employee" && row.targetId === person &&
      /unhappy|resig[n]|depart|retention|leav/i.test(row.title + " " + row.message));
  for (const layout of layouts) {
    const markup = renderRoster(state, layout);
    expect.soft(quote(markup), layout + " expected hourly pay").toBe(role.salaryPerExpenseInterval);
    expect.soft(enabledRaise(markup, target), layout + " affordable manual action").toBe(true);
    expect.soft(amounts(textOf(markup))).toContain((target - role.minimumSalaryPerExpenseInterval) * (day / 60));
    expect.soft(markup).toContain("Increase " + syntheticName);
    expect.soft(markup).toContain("Decrease " + syntheticName);
    expect.soft(markup).not.toMatch(/role="(?:switch|alertdialog)"|auto[- ]?(?:raise|payroll)/i);
  }
  expect.soft(notices(state)).toHaveLength(1);
  expect(notices(continued)).toHaveLength(1);
  expect(member(native(continued)).resignationNotice).toEqual([state.facilityTick]);
  expect(continued.events.filter(event => event.type === "staff_departure_risk")).toHaveLength(0);
  expect(Object.keys(continued.alertHumor.conditionLastEmittedTicks).some(key => key.includes(person))).toBe(false);
});

it("displays the achieved individual training and tenure expectation beside unchanged wages", () => {
  const peer = "synthetic.welfare.training-peer";
  let state = quietClinic("trained-display");
  wing(state, ["evs_closet", "evs_closet", "training"]);
  state = hire(hire(state, support, person, syntheticName), support, peer, "Arden Quinn");
  state = until(state, day, current => current.employees.every(employee => employee.pathIndex >= employee.path.length - 1), "both peers at work");
  state = apply(state, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.display.train" });
  state = until(state, day, current => member(current).trainingLevel === 2, "achieved individual training");
  const role = roleOf(state);
  const mature = native(legacySave(state, { tick: 8 * day + 41 }));
  expect([member(mature).salaryPerExpenseInterval, member(mature, peer).salaryPerExpenseInterval])
    .toEqual([role.salaryPerExpenseInterval, role.salaryPerExpenseInterval]);
  expect(member(mature, peer).trainingLevel).toBe(1);
  const trained = expectedHourlyPay(member(mature), role, mature.facilityTick);
  const untrained = expectedHourlyPay(member(mature, peer), role, mature.facilityTick);
  expect(trained).toBeGreaterThan(untrained);
  expect(untrained).toBeGreaterThan(role.salaryPerExpenseInterval);
  for (const layout of layouts) {
    expect.soft(quote(renderRoster(mature, layout)), layout + " trained wage quote").toBe(toCents(trained));
    expect.soft(quote(renderRoster(mature, layout, peer)), layout + " same-role peer quote").toBe(toCents(untrained));
  }
});

it("prices the next accrued posting and offers no funded token rescue at the prior maximum", () => {
  const { opening, role, target } = cutClinic("affordability");
  const threshold = context.balanceRelease.emergencyGlp1.lowCashAlertThreshold * 100;
  const nextPosting = opening.facilityTick + 1;
  const withAccrual = (cashCents: number) => {
    const old = legacySave(opening, { cashCents, nextPosting });
    old.operatingAccrualSixtiethCents = (threshold + 100) * 60 + 43;
    return old;
  };
  const full = wage(native(withAccrual(threshold + 500)), role.minimumSalaryPerExpenseInterval);
  const proposed = wage(full, target);
  const postingCents = Math.floor((full.operatingAccrualSixtiethCents -
    getOperatingExpensePerFacilityHour(proposed, context) * 100) / 60);
  expect(postingCents - 1).toBeGreaterThan(threshold);
  expect(advance(proposed).cashCents).toBe(proposed.cashCents - postingCents);
  const funded = wage(native(withAccrual(postingCents)), role.minimumSalaryPerExpenseInterval);
  const short = wage(native(withAccrual(postingCents - 1)), role.minimumSalaryPerExpenseInterval);

  const maximum = role.maximumSalaryPerExpenseInterval;
  const raised = wage(opening, maximum);
  const poor = native(legacySave(raised, { moods: { [person]: 40 } }));
  const cut = wage(poor, maximum - role.salaryAdjustmentStep);
  const token = wage(cut, maximum);
  for (const layout of layouts) {
    expect.soft(quote(renderRoster(funded, layout)), layout + " funded quote").toBe(role.salaryPerExpenseInterval);
    expect.soft(quote(renderRoster(short, layout)), layout + " unfunded quote").toBe(role.salaryPerExpenseInterval);
    expect.soft(enabledRaise(renderRoster(funded, layout), target), layout + " exact affordable posting").toBe(true);
    expect.soft(enabledRaise(renderRoster(short, layout), target), layout + " one cent short").toBe(false);
    expect.soft(quote(renderRoster(cut, layout)), layout + " prior maximum quote").toBe(role.salaryPerExpenseInterval);
    expect.soft(enabledRaise(renderRoster(cut, layout), maximum), layout + " no new fair high").toBe(false);
    expect.soft(textOf(renderRoster(cut, layout))).toMatch(/comfort|praise|break|wellbeing|restore|recover/i);
  }
  expect.soft(member(cut).resignationNotice).toBeDefined();
  expect(member(token).resignationNotice).toEqual(member(cut).resignationNotice);
  expect(member(token).payReviewAtTick).toBe(member(cut).payReviewAtTick);
  expect(getEmployeeEffectiveMorale(token, member(token))).toBe(getEmployeeEffectiveMorale(cut, member(cut)));
});

type Session = Awaited<ReturnType<typeof operationalSessionFixture>>["session"];

function salary(id: string, dollars: number): GameCommand {
  return { type: "SET_EMPLOYEE_SALARY", employeeId: person, salaryPerExpenseInterval: dollars, operationId: id };
}

async function execute(session: Session, command: GameCommand) {
  const accepted = await session.executeControllerCommand(command, context);
  expect(accepted?.operationReceipts[command.operationId]?.status, command.type).toBe("applied");
  return session.state;
}

async function pulse(session: Session, id: string) {
  const command = { type: "ADVANCE_TICK" as const, operationId: id,
    advancedAtRealMs: session.state.createdAtRealMs + (session.state.facilityTick + 1) * 1_000 };
  const accepted = await session.advanceClock(command, context);
  expect(accepted?.operationReceipts[id]?.status).toBe("applied");
  return session.state;
}

const payroll = (state: GameState) =>
  Math.round(state.totalOperatingExpenses * 100) * 60 + state.operatingAccrualSixtiethCents;

it("settles the last minute and bulk versus same-tick grid steps through the engine and coordinator", async () => {
  const opened = advance(hire(quietClinic("engine-interval"), receptionist)) as ReturnType<typeof native>;
  const mature = legacySave(opened, { tick: 3 * day });
  if (opened.staffWelfareStartedAtTick !== undefined) mature.staffWelfareStartedAtTick = opened.staffWelfareStartedAtTick;
  const f = await operationalSessionFixture({}, mature);
  const others: (typeof f)[] = [];
  try {
    expect(f.session.usesOperationalEngine).toBe(true);
    const role = roleOf(f.session.state);
    const fast = async (length: number, label: string) => {
      for (let elapsed = 0; elapsed < length; elapsed += 500) {
        await execute(f.session, { type: "DEV_FAST_FORWARD", tickCount: Math.min(500, length - elapsed),
          operationId: label + "." + elapsed });
      }
    };
    const before = f.session.state;
    const interval = openingPayInterval(before);
    const start = await execute(f.session, salary("welfare.engine.cut", role.minimumSalaryPerExpenseInterval));
    await fast(day - 1, "welfare.engine.low");
    const late = f.session.state;
    const restored = await execute(f.session, salary("welfare.engine.late", role.salaryPerExpenseInterval));
    const final = await pulse(f.session, "welfare.engine.final-minute");
    const lowHourlyCents = Math.round(-getOperatingExpensePerFacilityHour(start, context) * 100);
    const restoredHourlyCents = Math.round(-getOperatingExpensePerFacilityHour(restored, context) * 100);
    expect(late.facilityTick).toBe(start.facilityTick + day - 1);
    expect(payroll(late) - payroll(start)).toBe(lowHourlyCents * (day - 1));
    expect(payroll(final) - payroll(late)).toBe(restoredHourlyCents);
    expect.soft(member(restored).payStrainU ?? 0, "old-rate 599 minutes").toBe(interval.pressureBeforeRestore);
    expect.soft(member(final).payStrainU ?? 0, "new-rate final minute").toBe(interval.pressureAfterRestore);

    const bulk = await operationalSessionFixture({}, late);
    others.push(bulk);
    const steps = await operationalSessionFixture({}, late);
    others.push(steps);
    const high = role.maximumSalaryPerExpenseInterval;
    const once = await execute(bulk.session, salary("welfare.engine.bulk", high));
    for (let amount = role.minimumSalaryPerExpenseInterval + role.salaryAdjustmentStep; amount <= high; amount += role.salaryAdjustmentStep) {
      await execute(steps.session, salary("welfare.engine.step." + amount, amount));
    }
    expect(member(steps.session.state)).toEqual(member(once));
    expect(payroll(steps.session.state)).toBe(payroll(once));
    expect(await bulk.session.durable()).toBe(true);
    expect(await steps.session.durable()).toBe(true);
    expect.soft(member(once).payReviewAtTick, "one meaningful review for either engine path").toBe(late.facilityTick);
    expect.soft(member(once).payStrainU ?? 0).toBe(0);
  } finally {
    for (const fixture of [f, ...others]) { fixture.session.dispose(); fixture.coordinator.dispose(); }
  }
});

it("journals only admitted commands through a paid warning, raise and unpaid exit, with an actual idle drain", async () => {
  const employee = "synthetic.welfare.journal-exit";
  const clinic = quietClinic("journal");
  wing(clinic, ["examination", "evs_closet"]);
  const learned = earnReview(hire(hire(clinic, receptionist, person), support, employee), "journal");
  const role = roleOf(learned.state);
  const penalty = (role.salaryPerExpenseInterval - role.minimumSalaryPerExpenseInterval) / role.salaryAdjustmentStep * role.moralePerSalaryStep;
  const firstPosting = learned.state.facilityTick + 3;
  const old = legacySave(learned.state, { cashCents: 0, nextPosting: firstPosting,
    moods: { [person]: 55 + penalty, [employee]: 0 } });
  // Finish the review before tracing commands; it contributes no future cash.
  const f = await operationalSessionFixture({}, old);
  try {
    expect(f.session.usesOperationalEngine).toBe(true);
    expect(await f.session.durable()).toBe(true);
    const start = f.session.state;
    const store = f.coordinator.journal!, key = cloudCampaignStorageKey(f.scope);
    const original = (await store.read(key))!.head;
    const append = vi.spyOn(store, "append");
    const write = vi.spyOn(f.cache, "write");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(f.clock.wall);
    const admitted: [string, GameCommand["type"]][] = [];
    const cut = await execute(f.session, salary("welfare.journal.cut", role.minimumSalaryPerExpenseInterval));
    admitted.push(["welfare.journal.cut", "SET_EMPLOYEE_SALARY"]);
    // This is a genuine raise before payroll posts. The warning and the
    // deferred exit must ride the existing admitted commands.
    const rescue = await execute(f.session, salary("welfare.journal.raise", role.maximumSalaryPerExpenseInterval));
    admitted.push(["welfare.journal.raise", "SET_EMPLOYEE_SALARY"]);
    for (let minute = 1; minute <= 3; minute++) {
      const id = "welfare.journal.minute." + minute;
      await pulse(f.session, id);
      admitted.push([id, "ADVANCE_TICK"]);
    }
    const activity = LOCAL_COMMIT_MS + 4 * LOCAL_TICK_COMMIT_MS;
    f.clock.advance(activity);
    await vi.advanceTimersByTimeAsync(activity);
    await vi.waitFor(async () => expect((await store.read(key))!.head.highWater).toBeGreaterThan(original.highWater));
    const stored = (await store.read(key))!;
    const actual = stored.rows.filter(row => row.version > original.highWater).flatMap(row => row.delta?.records ?? [])
      .filter(record => record.kind === "transition")
      .map(record => {
        const { command } = record.value as unknown as { command: GameCommand };
        return [command.operationId, command.type];
      });
    expect(actual).toEqual(admitted);
    const flushes = append.mock.calls.length;
    expect(flushes).toBeGreaterThan(0);
    expect(flushes).toBeLessThan(admitted.length);
    f.clock.advance(activity);
    await vi.advanceTimersByTimeAsync(activity);
    await f.session.pulse();
    expect(append).toHaveBeenCalledTimes(flushes);
    expect(write).not.toHaveBeenCalled();
    const saved = (await prepareJournal(store, key, f.coordinator.codec, { local: true, encode: false }))!.state!;
    expect(saved.facilityTick).toBe(firstPosting);
    expect(saved.events.filter(event => event.type === "staff_quit")).toHaveLength(1);
    expect(JSON.stringify(saved.learningHistories)).toBe(JSON.stringify(start.learningHistories));
    expect(saved.learningHistories[learned.concept]?.card.dueAtMs).toBe(learned.state.learningHistories[learned.concept]?.card.dueAtMs);
    expect(getConceptReviewCount(saved.learningHistories[learned.concept])).toBe(1);
    expect(saved.reviewIntents).toEqual(old.reviewIntents);
    console.info("welfare journal prefix", JSON.stringify({ commands: actual, flushes, idleFlushes: append.mock.calls.length - flushes,
      rows: stored.head.highWater - original.highWater, reviewedDue: saved.learningHistories[learned.concept]?.card.dueAtMs }));
    vi.useRealTimers();
    expect(await f.session.saveAndClose(context)).toBe(true);
    const closed = (await prepareJournal(store, key, f.coordinator.codec, { local: true, encode: false }))!.state!;
    expect(closed.paused).toBe(true);
    expect([closed.facilityTick, closed.cashCents, closed.operatingAccrualSixtiethCents])
      .toEqual([saved.facilityTick, saved.cashCents, saved.operatingAccrualSixtiethCents]);
    expect(closed.employees).toEqual(saved.employees);
    expect(JSON.stringify(closed.learningHistories)).toBe(JSON.stringify(saved.learningHistories));
    expect.soft(member(cut).resignationNotice).toEqual([cut.facilityTick]);
    expect.soft(member(rescue).resignationNotice).toBeUndefined();
    const reviewAnchor = Math.max(member(closed).hiredAtFacilityTick, (closed as ReturnType<typeof native>).staffWelfareStartedAtTick ?? member(closed).hiredAtFacilityTick);
    expect({
      effectiveReviewTick: member(closed).payReviewAtTick ?? reviewAnchor,
      hasStoredReviewTick: Object.hasOwn(member(closed), "payReviewAtTick"),
    }).toEqual({ effectiveReviewTick: rescue.facilityTick, hasStoredReviewTick: rescue.facilityTick !== reviewAnchor });
  } finally { vi.useRealTimers(); f.session.dispose(); f.coordinator.dispose(); }
});

it("preserves the approved campaign clocks and real learning through the 49-person released envelope", async () => {
  const clinic = ownerScaleClinic();
  expect(clinic.employees).toHaveLength(49);
  expect(clinic.rooms).toHaveLength(175);
  const learned = earnReview(clinic, "envelope");
  let reviewed = learned.state;
  for (const employee of clinic.employees) {
    reviewed = wage(reviewed, roleOf(reviewed, employee.id).maximumSalaryPerExpenseInterval, employee.id);
  }
  const revised = advance(reviewed) as ReturnType<typeof native>;
  // Give the released codec both legal mid-shift facts even on the base.
  // The domain suite independently requires genuine commands to establish them.
  revised.staffWelfareStartedAtTick = clinic.facilityTick;
  revised.staffWelfareSettledAtTick = learned.state.facilityTick;
  const previous = legacySave(revised);
  const campaign: CloudCampaignMetadata = { campaignId: revised.campaignId, name: "Synthetic Welfare Clinic", status: "resumable",
    createdAtRealMs: revised.createdAtRealMs, updatedAtRealMs: revised.createdAtRealMs,
    tutorial: { guidance: null, introDismissed: true, dailyRoutineTipAcknowledgments: [], dailyRoutinePause: null } };
  const lineage = { branchId: "welfare.envelope.synthetic", sequence: 0, parents: [] };
  const old = await encodeCloudSnapshot({ state: previous, campaign, lineage });
  console.info("welfare envelope opening bytes", JSON.stringify(old.sizes));
  const encoded = await encodeCloudSnapshot({ state: revised, campaign, lineage });
  const load = (snapshot: typeof encoded.snapshot) => loadCloudSnapshot({ snapshot, revision: "1", expectedRevision: "1", expectedCampaignId: revised.campaignId, lineage });
  const [baseline, loaded] = await Promise.all([load(old.snapshot), load(encoded.snapshot)]);
  console.info("welfare envelope same-prefix bytes", JSON.stringify({ withoutWelfare: old.sizes, withWelfare: encoded.sizes,
    delta: Object.fromEntries(Object.entries(encoded.sizes).map(([key, size]) => [key, size - old.sizes[key as keyof typeof old.sizes]])) }));
  expect(loaded.state.employees).toEqual(revised.employees);
  expect(loaded.state.cashCents).toBe(revised.cashCents);
  expect(loaded.state.operatingAccrualSixtiethCents).toBe(revised.operatingAccrualSixtiethCents);
  expect(loaded.state.facilityTick).toBe(revised.facilityTick);
  expect(JSON.stringify(loaded.state.learningHistories)).toBe(JSON.stringify(baseline.state.learningHistories));
  expect(loaded.state.learningHistories[learned.concept]?.card.dueAtMs).toBe(learned.state.learningHistories[learned.concept]?.card.dueAtMs);
  expect(getConceptReviewCount(loaded.state.learningHistories[learned.concept])).toBe(1);
  const decoded = loaded.state as ReturnType<typeof native>;
  expect.soft(decoded.staffWelfareStartedAtTick).toBe(revised.staffWelfareStartedAtTick);
  expect.soft(decoded.staffWelfareSettledAtTick).toBe(revised.staffWelfareSettledAtTick);
  expect(decoded.employees.every(employee => employee.payReviewAtTick === learned.state.facilityTick)).toBe(true);
});
