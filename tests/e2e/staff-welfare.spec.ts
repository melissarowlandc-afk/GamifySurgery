import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { SERVICE_INCOME_CATALOG } from "@gamify-surgery/balance-config";
import { getEmployeeEffectiveMorale, serializeGameState, type GameState } from "@gamify-surgery/game-domain";
import { samePoint, sharedSpaceFixture } from "../../packages/game-domain/tests/periop-shared-working-space-fixture";
import { advance, apply, breakClinic, breakTask, breakTravelBound, context, day, hire, legacySave, member, native,
  occupySharedBedside, paidSeed, person, quietClinic, roleOf, shortBreakSeed, syntheticName, until, wage, wing } from "../../packages/game-domain/tests/staff-welfare.fixture";
import { installFreshLocalProfile, installRememberedLocalAccess, resumeLocalCampaign } from "./helpers";
import { readDurableLocalState, showClinicPanels } from "./ui-density-helpers";

const receptionist = "staff.receptionist";
const periop = "staff.periop_nurse";
const evs = "staff.evs_worker";
const endoscopy = "income.endoscopy";
const quote = /\b(?:expect(?:ed|ation)?|fair|target|market|benchmark|recommended)\s*(?:(?:hourly|base|rate|salary|pay|wage)\s*)*[^\w$]{0,12}\$\s*(\d[\d,]*(?:\.\d{1,2})?)/i;
const retention = /unhappy|resig[n]|depart|retention|leav|staff morale/i;
const phoneLayout = (info: TestInfo) => info.project.use.isMobile === true;
const cash = (text: string) => [...text.matchAll(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)/g)].map(match => Number(match[1]!.replaceAll(",", "")));

test.beforeEach(({}, info) => {
  const viewport = info.project.use.viewport;
  test.skip(!phoneLayout(info) && (!viewport || viewport.width < 1440), "Full desktop and phone behavior gate");
});

async function recordOrigin(page: Page, baseURL: string | undefined, info: TestInfo, phase: string) {
  if (!baseURL) throw new Error("Set Playwright baseURL to the manager's Vite instance");
  const actual = await page.evaluate(() => location.origin);
  await info.attach("synthetic-" + phase + "-origin", { body: actual, contentType: "text/plain" });
  expect(actual).toBe(new URL(baseURL).origin);
}

async function open(page: Page, baseURL: string | undefined, state: GameState, name: string, info: TestInfo,
  { alreadyPaused = false }: { alreadyPaused?: boolean } = {}) {
  const paused = alreadyPaused ? state
    : apply(state, { type: "SET_PAUSED", paused: true, operationId: "welfare.browser.pause." + name });
  await installRememberedLocalAccess(page);
  await page.addInitScript(layout => localStorage.setItem("gamify-surgery.presentation-layout.v1", layout), phoneLayout(info) ? "phone" : "desktop");
  const profile = { schemaVersion: 2, nextCampaignNumber: 2, activeCampaignId: paused.campaignId,
    tutorialsEnabled: false, campaigns: [{ campaignId: paused.campaignId, name, status: "resumable",
      createdAtRealMs: paused.createdAtRealMs, updatedAtRealMs: paused.createdAtRealMs, serializedState: serializeGameState(paused) }] };
  await installFreshLocalProfile(page, profile);
  await page.goto("/");
  await recordOrigin(page, baseURL, info, "opened");
  await resumeLocalCampaign(page, name);
  await expect(page.locator(phoneLayout(info) ? ".mobile-shell" : ".game-shell")).toBeVisible();
  await expect(page.getByRole("region", { name: "Loading clinic", includeHidden: true })).toBeHidden();
}

async function openRole(page: Page, info: TestInfo, role: string) {
  if (phoneLayout(info)) {
    await page.getByRole("button", { name: "Manage", exact: true }).click();
    const manage = page.locator(".mobile-manage");
    await manage.getByRole("tab", { name: "Employees", exact: true }).click();
    await manage.locator('[data-staff-role-id="' + role + '"]').click();
    return manage;
  }
  await showClinicPanels(page);
  await page.getByRole("button", { name: "Enter Management Mode", exact: true }).click();
  const panel = page.locator(".management-panel");
  const toggle = panel.locator('[data-staff-role-id="' + role + '"] .staff-role-toggle');
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  return panel;
}

function employeeCard(page: Page, id: string) {
  return page.locator('article[data-employee-id="' + id + '"]:visible');
}

async function employeeDetails(page: Page, info: TestInfo, role: string, id: string, name: string): Promise<Locator> {
  const manage = await openRole(page, info, role);
  if (phoneLayout(info)) await manage.getByRole("button", { name: "Employee details for " + name, exact: true }).click();
  const details = employeeCard(page, id);
  await expect(details).toContainText(name);
  return details;
}

async function openWarning(page: Page, info: TestInfo, id: string, name: string) {
  if (phoneLayout(info)) await page.getByRole("button", { name: /^Alerts\b/i }).click();
  else await showClinicPanels(page);
  const rows = page.locator("article[data-need-id]:visible, article[data-message-id]:visible")
    .filter({ hasText: name }).filter({ hasText: retention }).filter({ has: page.getByRole("button") });
  await rows.first().getByRole("button").first().click();
  const card = employeeCard(page, id);
  await expect(card).toBeVisible();
  await expect(card).toContainText(name);
  return card;
}

async function exitManagement(page: Page, info: TestInfo) {
  await page.getByRole("button", { name: phoneLayout(info) ? "Close Manage" : "Done", exact: true }).click();
}

async function saveAndReopen(page: Page, baseURL: string | undefined, info: TestInfo, name: string) {
  await page.getByRole("button", { name: "Save & Close", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Safe to close this tab", exact: true })).toBeVisible();
  const saved = await readDurableLocalState(page);
  await page.reload();
  await recordOrigin(page, baseURL, info, "reopened");
  if (await page.getByRole("button", { name: "Resume " + name, exact: true }).isVisible()) await resumeLocalCampaign(page, name);
  await expect(page.getByTestId("facility-canvas")).toBeVisible();
  await expect(page.getByRole("region", { name: "Loading clinic", includeHidden: true })).toBeHidden();
  const reopened = await readDurableLocalState(page);
  expect(reopened.facilityTick).toBe(saved.facilityTick);
  expect(reopened.cashCents).toBe(saved.cashCents);
  expect(JSON.stringify(reopened.learningHistories)).toBe(JSON.stringify(saved.learningHistories));
  expect(reopened.employees).toEqual(saved.employees);
  return reopened;
}

async function runClinic(page: Page) {
  const fast = page.getByRole("button", { name: "Set facility speed to 4x", exact: true });
  if (await fast.isVisible()) await fast.click();
  else for (const speed of [1, 2]) {
    const cycle = page.getByRole("button", { name: "Facility speed " + speed + "x. Cycle speed", exact: true });
    if (await cycle.isVisible()) await cycle.click();
  }
  await page.getByRole("button", { name: "Resume facility time", exact: true }).click();
}

async function pause(page: Page) {
  await page.getByRole("button", { name: "Pause facility time", exact: true }).click();
  await expect.poll(async () => (await readDurableLocalState(page)).paused).toBe(true);
}
const openDialogs = (page: Page) => page.locator('dialog[open]:visible, [role="dialog"]:visible, [role="alertdialog"]:visible')
  .evaluateAll(nodes => nodes.map(node => ({ role: node.getAttribute("role") ?? node.tagName, label: node.getAttribute("aria-label"),
    labelledBy: node.getAttribute("aria-labelledby") })));

test("opens the named employee from the active paid notice and manually rescues it across Save & Close", async ({ page, baseURL }, info) => {
  const name = "Synthetic Staff Welfare Clinic";
  const clinic = hire(quietClinic("browser-manual"), receptionist, person, syntheticName);
  const role = roleOf(clinic);
  const initial = native(legacySave(advance(clinic, 35), { moods: { [person]: 55 +
    (role.salaryPerExpenseInterval - role.minimumSalaryPerExpenseInterval) / role.salaryAdjustmentStep * role.moralePerSalaryStep } }));
  const low = wage(initial, role.minimumSalaryPerExpenseInterval);
  const confirmations: string[] = [];
  page.on("dialog", dialog => { confirmations.push(dialog.type()); void dialog.dismiss(); });
  await open(page, baseURL, low, name, info);
  const details = await openWarning(page, info, person, syntheticName);
  const before = await readDurableLocalState(page);
  expect(member(before).resignationNotice).toEqual([low.facilityTick]);
  expect(member(before).salaryPerExpenseInterval).toBe(role.minimumSalaryPerExpenseInterval);
  expect(cash((await details.innerText()).match(quote)?.[0] ?? "")[0]).toBe(role.salaryPerExpenseInterval);
  const target = role.salaryPerExpenseInterval + role.salaryAdjustmentStep;
  const action = details.getByRole("button", { name: /\b(?:raise|increase|adjust|review|pay)\b/i }).filter({ hasText: /\$\s*\d/ });
  await expect(action).toBeEnabled();
  expect(cash(await action.innerText())).toContain(target);
  expect(cash(await details.innerText())).toContain((target - role.minimumSalaryPerExpenseInterval) * day / 60);
  const existingDialogs = (await openDialogs(page)).map(dialog => JSON.stringify(dialog));
  await action.click();
  await expect.poll(async () => ({
    salary: member(await readDurableLocalState(page)).salaryPerExpenseInterval,
    newDialogs: (await openDialogs(page)).filter(dialog => !existingDialogs.includes(JSON.stringify(dialog))),
  })).toEqual({ salary: target, newDialogs: [] });
  expect(confirmations).toEqual([]);
  const managementClose = page.getByRole("button", { name: phoneLayout(info) ? "Close Manage" : "Done", exact: true });
  if (await managementClose.isVisible()) await managementClose.click();
  const reopened = await saveAndReopen(page, baseURL, info, name);
  const rescued = member(reopened);
  const reviewAnchor = Math.max(rescued.hiredAtFacilityTick, reopened.staffWelfareStartedAtTick ?? rescued.hiredAtFacilityTick);
  expect(reviewAnchor).toBe(before.facilityTick);
  expect(rescued.payReviewAtTick ?? reviewAnchor).toBe(before.facilityTick);
  expect(Object.hasOwn(rescued, "payReviewAtTick")).toBe(false);
  expect(member(reopened).resignationNotice).toBeUndefined();
  expect(reopened.cashCents).toBe(before.cashCents);

  await runClinic(page);
  await expect.poll(async () => (await readDurableLocalState(page)).facilityTick).toBeGreaterThan(reopened.facilityTick);
  await pause(page);
  const laterDetails = await employeeDetails(page, info, receptionist, person, syntheticName);
  const later = await readDurableLocalState(page);
  expect(later.facilityTick).toBeGreaterThan(reviewAnchor);
  const laterTarget = target + role.salaryAdjustmentStep;
  const increase = laterDetails.getByRole("button", { name: "Increase " + syntheticName + "'s salary", exact: true });
  await expect(increase).toBeEnabled();
  const laterDialogs = (await openDialogs(page)).map(dialog => JSON.stringify(dialog));
  await increase.click();
  await expect.poll(async () => {
    const employee = member(await readDurableLocalState(page));
    return {
      salary: employee.salaryPerExpenseInterval,
      reviewAtTick: employee.payReviewAtTick,
      newDialogs: (await openDialogs(page)).filter(dialog => !laterDialogs.includes(JSON.stringify(dialog))),
    };
  }).toEqual({ salary: laterTarget, reviewAtTick: later.facilityTick, newDialogs: [] });
  expect(confirmations).toEqual([]);
  await exitManagement(page, info);
  const reopenedLater = member(await saveAndReopen(page, baseURL, info, name));
  expect(reopenedLater.payReviewAtTick).toBe(later.facilityTick);
  expect(reopenedLater.salaryPerExpenseInterval).toBe(laterTarget);
  expect(reopenedLater.resignationNotice).toBeUndefined();
});

test("witnesses actual seated break work at full morale after a native opening", async ({ page, baseURL }, info) => {
  const name = "Synthetic Happy Break Clinic";
  const { seed, offset } = shortBreakSeed(person, 1, 4_000, 12);
  const checkpoint = breakClinic(seed);
  const duration = context.balanceRelease.environment.levelThreeSupport.breakDurationMinutes;
  await open(page, baseURL, checkpoint, name, info);
  const before = await readDurableLocalState(page);
  expect(getEmployeeEffectiveMorale(before, member(before))).toBe(100);
  await runClinic(page);
  await expect.poll(async () => {
    const saved = await readDurableLocalState(page);
    const task = breakTask(saved);
    return task !== undefined && task.workMinutesRemaining < duration && task.workMinutesRemaining > 0;
  }, { timeout: 40_000 }).toBe(true);
  await expect.poll(async () => member(await readDurableLocalState(page)).lastBreakAtFacilityTick, { timeout: 40_000 })
    .toBeGreaterThanOrEqual(day + offset + duration - 1);
  const completed = await readDurableLocalState(page);
  expect(member(completed).lastBreakAtFacilityTick).toBeLessThanOrEqual(day + offset + breakTravelBound(checkpoint));
  expect(breakTask(completed)).toBeUndefined();
  expect(getEmployeeEffectiveMorale(completed, member(completed))).toBe(100);
});

test("shows an optional paid departure while real accepted training returns", async ({ page, baseURL }, info) => {
  const name = "Synthetic Safe Exit Clinic";
  const clinic = quietClinic("browser-voluntary");
  wing(clinic, ["evs_closet", "training"]);
  let working = hire(clinic, evs, person, syntheticName);
  working = until(working, day, state => member(state).pathIndex >= member(state).path.length - 1, "employee arrived at work");
  working = apply(working, { type: "TRAIN_EMPLOYEE", employeeId: person, operationId: "welfare.browser.training" });
  working = until(working, day, state => member(state).training?.stage === "training", "employee seated in paid training");
  const ready = legacySave(working, { tick: 2 * day - 1, moods: { [person]: 40 } });
  member(ready).training!.lastProgressAtFacilityTick = ready.facilityTick;
  ready.staffWelfareStartedAtTick = 0;
  member(ready).resignationNotice = [0];
  ready.campaignSeed = paidSeed([person], 0, 2 * day);
  await open(page, baseURL, advance(ready), name, info);
  const details = await employeeDetails(page, info, evs, person, syntheticName);
  const opening = await readDurableLocalState(page);
  expect(member(opening).resignationNotice).toEqual([0, 1]);
  expect(member(opening).training?.paidAmount).toBe(member(working).training?.paidAmount);
  await expect(details).toContainText(retention);
  await exitManagement(page, info);
  await runClinic(page);
  await expect.poll(async () => (await readDurableLocalState(page)).employees.some(employee => employee.id === person), { timeout: 55_000 }).toBe(false);
  const departed = await readDurableLocalState(page);
  expect(departed.cashCents).toBeGreaterThan(0);
  expect(departed.events.filter(event => event.type === "staff_quit")).toHaveLength(1);
  expect(departed.facilityTick - opening.facilityTick).toBeGreaterThanOrEqual(member(opening).training!.remainingMinutes);
});

for (const unpaid of [false, true]) {
  test("B-013 does real bedside work through " + (unpaid ? "unpaid closure, drain and staffed reopening" : "paid last-role protection and reload"),
    async ({ page, baseURL }, info) => {
      test.setTimeout(210_000);
      const name = "Synthetic " + (unpaid ? "Unpaid" : "Paid") + " Bedside Clinic";
      const fixture = sharedSpaceFixture({ retained: true, midWalk: true, postOp: unpaid });
      const source = fixture.state;
      const nurses = source.employees.filter(employee => employee.staffRoleDefinitionId === periop);
      const tracked = unpaid ? occupySharedBedside(fixture) : nurses[0]!.id;
      const ids = unpaid ? nurses.map(employee => employee.id) : [tracked];
      if (!unpaid) source.employees = source.employees.filter(employee => employee.staffRoleDefinitionId !== periop || employee.id === tracked);
      const before = legacySave(source, unpaid ? { cashCents: 0, nextPosting: source.facilityTick + 1,
        moods: Object.fromEntries(ids.map(id => [id, 0])) } : { tick: 2 * day - 1, moods: { [tracked]: 40 } });
      if (unpaid) {
        before.serviceAppointmentsEnabled = true;
        before.nextServiceAppointmentTicks[endoscopy] = before.facilityTick + 2;
      } else {
        before.staffWelfareStartedAtTick = 0;
        member(before, tracked).resignationNotice = [0];
        before.campaignSeed = paidSeed(ids, 0, 2 * day);
      }
      // Preserve the synthetic blocker until the checkpoint has opened.
      before.paused = true;
      await open(page, baseURL, before, name, info, { alreadyPaused: true });
      const loaded = await readDurableLocalState(page);
      const byId = (state: GameState, id: string) => state.serviceOperations.find(operation => operation.id === id)!;
      const [older, , younger] = fixture.initialTasks;
      const task = (state: GameState, row: typeof older) =>
        byId(state, row!.id).periopNurseAttention!.tasks.find(candidate => candidate.phaseIndex === row!.phaseIndex)!;
      expect(task(loaded, older).remainingMinutes).toBe(older!.remaining);
      expect(samePoint(loaded.retailExternalActors.find(actor => actor.id === fixture.blockerId)?.path.at(-1), fixture.blockedPoint)).toBe(true);
      await runClinic(page);
      // A valid dispatcher can serve the reachable bed first. Wait for each
      // independent bedside witness before pausing and inspecting the checkpoint.
      for (const row of [younger, older]) {
        await expect.poll(async () => {
          const saved = await readDurableLocalState(page);
          const progress = task(saved, row);
          return progress.startedAtFacilityTick === null ? row!.remaining : progress.remainingMinutes;
        }, { timeout: 95_000 }).toBeLessThan(row!.remaining);
      }
      await pause(page);
      const progressed = await readDurableLocalState(page);
      for (const row of [older, younger]) {
        const progress = task(progressed, row);
        expect(progress.startedAtFacilityTick).not.toBeNull();
        expect(progress.startedAtFacilityTick! - loaded.facilityTick).toBeLessThanOrEqual(fixture.bound);
        if (progress.remainingMinutes) expect(byId(progressed, row!.id).periopBedReservation).toEqual(byId(loaded, row!.id).periopBedReservation);
        expect(byId(progressed, row!.id).frozenOperationPhases).toEqual(byId(loaded, row!.id).frozenOperationPhases);
      }
      expect(task(progressed, older).remainingMinutes).toBeLessThan(older!.remaining);
      if (unpaid) {
        expect(progressed.serviceOperations.filter(row => row.incomeLineId === endoscopy).every(row => fixture.patientIds.includes(row.id))).toBe(true);
        const worker = progressed.employees.find(employee => ids.includes(employee.id) && member(progressed, employee.id).resignationNotice?.[1] === 2);
        expect(worker, "unpaid nurse still owns accepted work at closure").toBeDefined();
        const details = await employeeDetails(page, info, periop, worker!.id, worker!.displayName);
        await expect(details).toContainText(/unpaid|payroll|depart|leav/i);
      } else {
        expect(ids.every(id => progressed.employees.some(employee => employee.id === id))).toBe(true);
        expect(progressed.events.filter(event => event.type === "staff_quit")).toHaveLength(0);
        const details = await employeeDetails(page, info, periop, tracked, member(progressed, tracked).displayName);
        await expect(details).toContainText(/coverage|protected|(?:last|required|only).{0,24}(?:role|nurse|staff)|replace/i);
      }
      await exitManagement(page, info);
      const restored = await saveAndReopen(page, baseURL, info, name);
      expect(task(restored, younger).remainingMinutes).toBe(task(progressed, younger).remainingMinutes);
      if (!unpaid) return;

      await runClinic(page);
      const drained = (snapshot: GameState) => ids.every(id => snapshot.employees.every(employee => employee.id !== id)) &&
        fixture.patientIds.every(id => byId(snapshot, id).completedAtFacilityTick !== null);
      await expect.poll(async () => drained(await readDurableLocalState(page)), { timeout: 95_000 }).toBe(true);
      await pause(page);
      const closed = await readDurableLocalState(page);
      const completionBound = fixture.bound + loaded.serviceOperations.flatMap(operation => operation.frozenOperationPhases ?? [])
        .reduce((minutes, phase) => minutes + phase.durationMinutes, 0);
      expect(Math.max(...fixture.patientIds.map(id => byId(closed, id).completedAtFacilityTick!)) - loaded.facilityTick)
        .toBeLessThanOrEqual(completionBound);
      expect(closed.events.filter(event => event.type === "staff_quit")).toHaveLength(ids.length);
      expect(closed.serviceOperations.filter(row => row.incomeLineId === endoscopy).every(row => fixture.patientIds.includes(row.id))).toBe(true);
      for (const id of fixture.patientIds) {
        const operation = byId(closed, id);
        expect(closed.serviceIncomeReceipts.filter(receipt => receipt.actorId === operation.actorId && receipt.incomeLineId === operation.incomeLineId))
          .toEqual([expect.objectContaining({ grossAmount: operation.quoteFee })]);
      }
      const role = await openRole(page, info, periop);
      const hireButton = role.locator("[data-staff-role-hire]:visible").filter({ hasText: /hire/i });
      const namedHire = role.locator(`[data-staff-role-id="${periop}"] button[data-staff-role-hire]:visible`);
      const hireNurse = phoneLayout(info) ? hireButton : namedHire;
      await expect(hireNurse).toBeEnabled();
      await hireNurse.click();
      await expect.poll(async () => (await readDurableLocalState(page)).employees.filter(employee => employee.staffRoleDefinitionId === periop).length).toBe(1);
      await exitManagement(page, info);
      await runClinic(page);
      await expect.poll(async () => (await readDurableLocalState(page)).serviceOperations.some(row =>
        row.incomeLineId === endoscopy && !fixture.patientIds.includes(row.id)), { timeout: 90_000 }).toBe(true);
      const reopened = await readDurableLocalState(page);
      const next = reopened.serviceOperations.find(row => row.incomeLineId === endoscopy && !fixture.patientIds.includes(row.id))!;
      const cadence = SERVICE_INCOME_CATALOG.find(line => line.id === endoscopy)!.operation!.arrivalCadenceMinutes!;
      expect(next.createdAtFacilityTick - closed.facilityTick).toBeLessThanOrEqual(day + cadence);
    });
}
