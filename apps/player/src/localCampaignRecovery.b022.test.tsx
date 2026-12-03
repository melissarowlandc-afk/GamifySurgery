import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serializeGameState, type GameState } from "@gamify-surgery/game-domain";
import { createGiftShopVisitClinic, createLegacyBrokenGiftShopSave } from "../../../packages/game-domain/tests/b022-gift-shop.fixture";
import { AuthenticatedPrototype } from "./App";
import type { TestElement } from "./mobile/testDom";
import { createFreshProfile, loadPrototypeProfile, PROTOTYPE_PROFILE_KEY, savePrototypeProfileResult } from "./session/prototypeStorage";
import { allElements, cleanupPhoneTests, phoneTestDom } from "./ui/testDomHarness";

// The canvas shell imports Phaser eagerly. The chooser, loader and storage codec stay real.
vi.mock("./AppShell", () => ({ AppShell: () => null }));

const clinicName = "B-022 Synthetic Clinic";

function localChooser() {
  const env = phoneTestDom();
  const storage = new Map<string, string>();
  Object.assign(env.browser, { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  return { ...env, storage };
}

function seedProfile(state: GameState) {
  const profile = createFreshProfile();
  profile.activeCampaignId = state.campaignId;
  profile.nextCampaignNumber = 2;
  profile.campaigns.push({ campaignId: state.campaignId, name: clinicName, status: "resumable",
    createdAtRealMs: state.createdAtRealMs, updatedAtRealMs: 123_000, state });
  expect(savePrototypeProfileResult(profile).ok).toBe(true);
}

function visible(node: TestElement): boolean {
  for (let ancestor: TestElement | null = node; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.attributes.hidden !== undefined || ancestor.attributes["aria-hidden"] === "true" ||
        (ancestor.tagName === "DIALOG" && ancestor.attributes.open === undefined) ||
        ancestor.style.display === "none" || ancestor.style.visibility === "hidden" ||
        ["SCRIPT", "STYLE", "TEMPLATE"].includes(ancestor.tagName)) return false;
  }
  return true;
}

function visibleButtons(root: TestElement) {
  return allElements(root, node => node.tagName === "BUTTON" && visible(node));
}

function visibleText(root: TestElement) {
  return new Set(allElements(root, node => node.childNodes.length === 0 && visible(node))
    .map(node => node.textContent.trim()).filter(Boolean));
}

afterEach(async () => {
  await cleanupPhoneTests();
  vi.restoreAllMocks();
});

describe("B-022 device campaign recovery", () => {
  let control: GameState;
  let broken: GameState;
  beforeAll(() => {
    control = createGiftShopVisitClinic();
    broken = createLegacyBrokenGiftShopSave(control);
    const mismatches = broken.retailOperations.filter(visit => {
      const cursor = visit.path[visit.pathIndex]!;
      return cursor.x !== visit.location.x || cursor.y !== visit.location.y;
    });
    expect(mismatches.map(visit => visit.status)).toEqual(["completed", "completed"]);
    expect(Object.values(broken.learningHistories).some(history => history.reviews.length > 0)).toBe(true);
  });

  it("opens a legacy device save and restores only the two stale locations", () => {
    localChooser();
    seedProfile(broken);
    const { profile, notice } = loadPrototypeProfile();
    expect(profile.campaigns, `Loaded ${profile.campaigns.length}/1 local campaigns. Loader reported: ${notice}`).toHaveLength(1);
    const row = profile.campaigns[0]!;
    expect(row).toMatchObject({ campaignId: broken.campaignId, name: clinicName, status: "resumable",
      createdAtRealMs: broken.createdAtRealMs, updatedAtRealMs: 123_000 });
    expect(profile.activeCampaignId).toBe(broken.campaignId);

    // The frozen path records where checkout ended. The stale display location
    // can be restored from its cursor without moving a live shopper or replaying a sale.
    const repaired = { ...broken, retailOperations: broken.retailOperations.map(visit => visit.status === "completed"
      ? { ...visit, location: visit.path[visit.pathIndex]! } : visit) };
    expect(JSON.stringify(row.state.learningHistories) === JSON.stringify(broken.learningHistories), "FSRS cards, due dates and reviews").toBe(true);
    const bytes = serializeGameState(row.state);
    expect(bytes === serializeGameState(repaired), "all bytes outside the two restored locations").toBe(true);
    expect(Buffer.byteLength(bytes)).toBe(Buffer.byteLength(serializeGameState(broken)));
  });

  it("offers the recovered campaign in the real guest chooser", async () => {
    const env = localChooser();
    const enabledChoices = () => visibleButtons(env.doc.body)
      .filter(button => button.attributes.disabled === undefined)
      .map(button => button.attributes["aria-label"] ?? button.textContent);
    // Mount the owning component at the chooser, without the outer auto-open flow.
    seedProfile(control);
    await env.render(<AuthenticatedPrototype key="intact" />);
    expect(enabledChoices().some(label => label.includes(clinicName))).toBe(true);

    seedProfile(broken);
    await env.render(<AuthenticatedPrototype key="legacy" />);
    const choices = enabledChoices();
    expect(choices).toContain("New Campaign");
    expect(choices.some(label => label.includes(clinicName)), `Enabled choices: ${choices.join(", ")}`).toBe(true);
  });

  it("shows a notice or chooser entry for a genuinely unreadable local row without a dialog", async () => {
    const env = localChooser();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const prompts = { alert: vi.fn(), confirm: vi.fn(), prompt: vi.fn() };
    Object.assign(env.browser, prompts);
    for (const [name, prompt] of Object.entries(prompts)) vi.stubGlobal(name, prompt);
    expect(savePrototypeProfileResult(createFreshProfile()).ok).toBe(true);
    await env.render(<AuthenticatedPrototype key="empty" />);
    expect(env.button("New Campaign").attributes.disabled).toBeUndefined();
    const emptyText = visibleText(env.doc.body);

    seedProfile(control);
    const persisted = JSON.parse(env.storage.get(PROTOTYPE_PROFILE_KEY)!) as { campaigns: { serializedState: string }[] };
    persisted.campaigns[0]!.serializedState = "{";
    env.storage.set(PROTOTYPE_PROFILE_KEY, JSON.stringify(persisted));
    await env.render(<AuthenticatedPrototype key="unreadable" />);

    expect(env.button("New Campaign").attributes.disabled).toBeUndefined();
    for (const prompt of Object.values(prompts)) expect(prompt).not.toHaveBeenCalled();
    expect(allElements(env.doc.body, node => visible(node) && (node.tagName === "DIALOG" ||
      ["alertdialog", "dialog"].includes(node.attributes.role ?? "")))).toHaveLength(0);
    // A notice can be outside the campaign list and can use any wording.
    const addedText = [...visibleText(env.doc.body)].filter(text => !emptyText.has(text));
    const choices = visibleButtons(env.doc.body).map(button => button.textContent);
    expect(addedText.length, `No visible notice or entry beyond the empty chooser. Choices: ${choices.join(", ")}`).toBeGreaterThan(0);
  });
});
