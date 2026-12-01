import { holdWorkerCommand, mountStallClinic, observeRosterCommits, workerReplies, workerRequests } from "./desktopStallAppTestSupport";
import { beforeAll, expect, it, vi } from "vitest";
import { ownerScaleClinic } from "./desktopLagAcceptanceFixtures";

async function measureManagement() {
  const app = await mountStallClinic(ownerScaleClinic());
  const initial = app.session.state;
  const roster = () => app.env.find(node => node.attributes.class === "panel staff-panel").textContent;
  const takeRoster = observeRosterCommits();
  const journal = vi.spyOn(app.cache.journal, "append");
  const release = holdWorkerCommand("RECORD_GUIDANCE_TOPIC_EXPOSURE");
  await app.env.click("Enter Management Mode");
  const click = takeRoster();
  const shownOnClick = roster();
  const sent = workerRequests().filter(request => request.kind === "command");
  const exposure = sent[0];
  if (exposure?.kind !== "command") throw Error("Management did not send a worker command");
  const beforeReply = app.session.state.operationReceipts[exposure.command.operationId];
  const replyAlreadyDelivered = workerReplies().some(reply => reply.id === exposure.id && reply.kind === "applied");
  await app.action(release);
  await app.frame();
  const reply = takeRoster();
  const shownOnReply = roster();
  const exposed = app.session.state;
  const guidanceRows = journal.mock.calls.flatMap(([, , , rows]) => rows);
  const replyDelivered = workerReplies().some(row => row.id === exposure.id && row.kind === "applied");

  const hire = app.env.find(node => node.tagName === "BUTTON" && /^Hire .*\(Receptionist\)$/.test(node.attributes["aria-label"] ?? ""));
  await app.env.clickElement(hire);
  await app.action(() => {});
  await app.frame();
  const staffChanged = takeRoster();
  return { initial, exposed, sent, exposure, beforeReply, replyAlreadyDelivered, replyDelivered, guidanceRows,
    click, reply, shownOnClick, shownOnReply, staffChanged, staffed: app.session.state, shownAfterHire: roster(),
    allCommands: workerRequests().filter(request => request.kind === "command").map(request => request.command.type) };
}

let result: Awaited<ReturnType<typeof measureManagement>>;
beforeAll(async () => { result = await measureManagement(); });

it("commits the employee roster once across Management entry and an unchanged guidance reply", () => {
  const { click, reply } = result;
  expect(click.map(row => row.phase)).toEqual(["mount"]);
  expect(reply.map(row => row.phase), "extra committed roster renders after guidance exposure").toEqual([]);
});

it("keeps the guidance command, receipt, journal row and roster data intact", () => {
  const { initial, exposed, sent, exposure, beforeReply, replyAlreadyDelivered, replyDelivered, guidanceRows, click, reply } = result;
  const tick = initial.facilityTick;
  const { operationId } = exposure.command;
  expect(sent).toHaveLength(1);
  expect(exposure.command).toEqual({ type: "RECORD_GUIDANCE_TOPIC_EXPOSURE", topicIds: ["management"], operationId });
  expect(beforeReply).toBeUndefined();
  expect(replyAlreadyDelivered).toBe(false);
  expect(replyDelivered).toBe(true);
  expect(exposed.operationReceipts[operationId]).toEqual({ operationId, commandType: "RECORD_GUIDANCE_TOPIC_EXPOSURE",
    status: "applied", message: "Guidance exposure saved.", facilityTick: tick });
  expect(exposed.alertHumor.guidanceTips?.topicActivity?.management).toEqual({ exposedAtTick: tick });
  expect(guidanceRows).toHaveLength(1);
  expect(guidanceRows[0]?.delta?.records.filter(record => record.kind === "transition").map(record => record.value)).toEqual([
    expect.objectContaining({ command: exposure.command }),
  ]);
  expect(exposed.employees).toEqual(initial.employees);
  expect(exposed.cashCents).toBe(initial.cashCents);
  expect(exposed.learningHistories).toEqual(initial.learningHistories);
  expect(result.shownOnReply).toBe(result.shownOnClick);
  expect(reply.map(row => row.data)).toEqual(reply.map(() => click[0]?.data));
});

it("commits updated staffing data after a real receptionist hire", () => {
  const { exposed, staffed, allCommands, staffChanged, shownOnReply, shownAfterHire } = result;
  expect(allCommands).toEqual(["RECORD_GUIDANCE_TOPIC_EXPOSURE", "HIRE_STAFF"]);
  expect(Object.keys(staffed.employees)).toHaveLength(Object.keys(exposed.employees).length + 1);
  expect(staffed.cashCents).toBeLessThan(exposed.cashCents);
  expect(staffChanged.some(row => row.phase === "update" && row.data !== result.click[0]?.data)).toBe(true);
  expect(shownAfterHire).not.toBe(shownOnReply);
});
