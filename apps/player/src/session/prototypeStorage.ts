import {
  PROTOTYPE_DOMAIN_CONTEXT,
  createInitialGameState,
  deserializeGameState,
  serializeGameState,
  type FounderIdentity,
  type GameState,
} from "@gamify-surgery/game-domain";
import { normalizeTutorialGuidanceRecords, type CampaignTutorialGuidance } from "./tutorialGuidance";
import { normalizeRetiredTutorialPauses } from "./dailyRoutineTutorialPause";
import { accountStorageKey } from "./accountStorageKey";
import { isStorageQuotaError, reclaimOptionalStorage } from "./storagePressure";
import { parseQuestionUsageReceipts, type QuestionUsageReceipt } from "../playtime/usageTypes";
import { RuntimeCatalogueRequired } from "../mobile/performance/runtimeCatalogue";

export const LEGACY_PROTOTYPE_SAVE_KEY = "gamify-surgery.prototype.save.v1";
export const PROTOTYPE_PROFILE_KEY = "gamify-surgery.prototype.profile.v1";
const PROFILE_SCHEMA_VERSION = 2;

export type LocalCampaignStatus = "resumable" | "archived";

export interface LocalCampaignRecord {
  campaignId: string;
  name: string;
  createdAtRealMs: number;
  updatedAtRealMs: number;
  status: LocalCampaignStatus;
  state: GameState;
}

export interface LocalPrototypeProfile {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  activeCampaignId: string | null;
  /** Retained only to migrate historical automatically named local saves. */
  nextCampaignNumber: number;
  tutorialsEnabled: boolean;
  /** Default for new clinics is separate from each clinic's skip/completion. */
  tutorialGuidanceByCampaign?: Record<string, CampaignTutorialGuidance>;
  tutorialIntroDismissedCampaignIds: string[];
  /** Completed optional operations tips, kept per campaign so a reload cannot replay them. */
  tutorialDailyRoutineTipAcknowledgments: Record<string, string[]>;
  /** Previous paused value while an operations tip owns the temporary pause. */
  tutorialDailyRoutinePauseByCampaign: Record<string, boolean>;
  campaigns: LocalCampaignRecord[];
  /** Atomic staging with a newly scored state; only opaque count receipts. */
  pendingUsageQuestions?: QuestionUsageReceipt[];
}

export interface LoadedPrototypeProfile {
  profile: LocalPrototypeProfile;
  notice: string;
  campaignReadNotice?: string;
}

export type PrototypeStorageFailureCategory =
  | "quota"
  | "security"
  | "not_allowed"
  | "unavailable"
  | "serialization"
  | "validation"
  | "unknown";

export interface PrototypeStorageFailure {
  category: PrototypeStorageFailureCategory;
  operation: "access" | "serialize" | "write" | "remove";
  name: string;
  message: string;
  profileCharacters?: number;
}

export type PrototypeSaveResult =
  | { ok: true; profileCharacters: number }
  | { ok: false; failure: PrototypeStorageFailure };

export type PrototypeResetResult =
  | { ok: true }
  | { ok: false; failure: PrototypeStorageFailure };

export interface PrototypeCampaignWriteGate {
  save: (profile: LocalPrototypeProfile) => PrototypeSaveResult;
  suppress: () => void;
  isSuppressed: () => boolean;
}

interface PersistedCampaignRecord {
  campaignId: string;
  name: string;
  createdAtRealMs: number;
  updatedAtRealMs: number;
  status: LocalCampaignStatus;
  serializedState: string;
}

interface PersistedPrototypeProfile {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  activeCampaignId: string | null;
  nextCampaignNumber: number;
  tutorialsEnabled: boolean;
  tutorialGuidanceByCampaign?: Record<string, CampaignTutorialGuidance>;
  tutorialIntroDismissedCampaignIds: string[];
  tutorialDailyRoutineTipAcknowledgments: Record<string, string[]>;
  tutorialDailyRoutinePauseByCampaign: Record<string, boolean>;
  campaigns: PersistedCampaignRecord[];
  pendingUsageQuestions?: QuestionUsageReceipt[];
}

// Whole-profile writes must carry unreadable rows through without including
// them in the playable campaign list or the local journal metadata.
const unreadableProfiles = new WeakMap<Storage, Map<string, readonly string[] | null>>();
const campaignReadNotice = "Some local campaigns could not be opened. Their saves are still on this device.";

function retainUnreadableRows(storage: Storage, key: string, rows: readonly string[] | null): void {
  const profiles = unreadableProfiles.get(storage);
  if (rows?.length === 0) profiles?.delete(key);
  else if (profiles) profiles.set(key, rows);
  else unreadableProfiles.set(storage, new Map([[key, rows]]));
}

function storageFailure(
  error: unknown,
  operation: PrototypeStorageFailure["operation"],
  profileCharacters?: number,
): PrototypeStorageFailure {
  const candidate = error as { name?: unknown; message?: unknown } | null;
  const name = typeof candidate?.name === "string" ? candidate.name : "UnknownError";
  const rawMessage =
    typeof candidate?.message === "string" ? candidate.message : String(error ?? "");
  const message = rawMessage.replace(/\s+/g, " ").trim().slice(0, 240);
  const category: PrototypeStorageFailureCategory =
    name === "QuotaExceededError"
      ? "quota"
      : name === "SecurityError"
        ? "security"
        : name === "NotAllowedError"
          ? "not_allowed"
          : name === "ValidationError"
            ? "validation"
            : "unknown";
  return {
    category,
    operation,
    name,
    message: message.length > 0 ? message : "No browser error message was provided.",
    ...(profileCharacters === undefined ? {} : { profileCharacters }),
  };
}

export function describePrototypeStorageFailure(
  failure: PrototypeStorageFailure,
): string {
  switch (failure.category) {
    case "quota":
      return "Browser storage is full. Clear local campaigns or free browser site data, then try saving again.";
    case "security":
      return "This browser blocked access to local storage. Use a normal, non-private browser window and allow site data.";
    case "not_allowed":
      return "This browser does not allow this site to save data. Check site-data permissions, then try again.";
    case "unavailable":
      return "Local storage is unavailable in this browser session. Check browser privacy or site-data settings.";
    case "serialization":
      return "The campaign could not be prepared for saving. Keep this tab open and try again.";
    case "validation":
      return "The campaign data could not be validated for saving. Keep this tab open and try again.";
    default:
      return "The browser rejected this save. Keep this tab open and try again, or clear local campaigns if you no longer need them.";
  }
}

function getBrowserStorage():
  | { ok: true; storage: Storage }
  | { ok: false; failure: PrototypeStorageFailure } {
  if (typeof window === "undefined") {
    return {
      ok: false,
      failure: {
        category: "unavailable",
        operation: "access",
        name: "StorageUnavailable",
        message: "Browser storage is not available outside a browser window.",
      },
    };
  }
  try {
    const storage = window.localStorage;
    if (storage === undefined || storage === null) {
      return {
        ok: false,
        failure: {
          category: "unavailable",
          operation: "access",
          name: "StorageUnavailable",
          message: "This browser session does not provide local storage.",
        },
      };
    }
    return { ok: true, storage };
  } catch (error) {
    return { ok: false, failure: storageFailure(error, "access") };
  }
}

function backupUnreadableProfile(storage: Storage, key: string, text: string): PrototypeStorageFailure | null {
  const backupKey = `${key}.unreadable-backup`;
  try {
    let backedUp = storage.getItem(backupKey);
    if (backedUp === null) {
      storage.setItem(backupKey, text);
      backedUp = storage.getItem(backupKey);
    }
    return backedUp === text ? null : {
      category: "validation",
      operation: "write",
      name: "UnreadableLocalProfile",
      message: "The unreadable profile could not be verified in its backup slot.",
    };
  } catch (error) {
    return storageFailure(error, "write", text.length);
  }
}

function createUniqueToken(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }

  const randomPart = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  return `${Date.now().toString(36)}-${randomPart.toString(36)}`;
}

export function createLocalCampaign(
  clinicName: string,
  existingCampaignIds: ReadonlySet<string> = new Set(),
  now = Date.now(),
  campaignSeed?: string,
  founder?: FounderIdentity,
): LocalCampaignRecord {
  let token = createUniqueToken();
  let campaignId = `campaign.local.${token}`;
  while (existingCampaignIds.has(campaignId)) {
    token = createUniqueToken();
    campaignId = `campaign.local.${token}`;
  }

  const state = createInitialGameState(PROTOTYPE_DOMAIN_CONTEXT, {
    campaignId,
    campaignSeed: campaignSeed ?? `prototype-seed.${token}`,
    createdAtRealMs: now,
    ...(founder ? { founder } : {}),
  });

  return {
    campaignId,
    name: normalizeClinicName(clinicName),
    createdAtRealMs: now,
    updatedAtRealMs: now,
    status: "resumable",
    state,
  };
}

export function createFreshProfile(): LocalPrototypeProfile {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    activeCampaignId: null,
    nextCampaignNumber: 1,
    tutorialsEnabled: true,
    tutorialGuidanceByCampaign: {},
    tutorialIntroDismissedCampaignIds: [],
    tutorialDailyRoutineTipAcknowledgments: {},
    tutorialDailyRoutinePauseByCampaign: {},
    campaigns: [],
  };
}

export function appendLocalCampaign(
  profile: LocalPrototypeProfile,
  founder: FounderIdentity,
  clinicName: string,
  now = Date.now(),
  campaignSeed?: string,
  guidanceEnabled = profile.tutorialsEnabled,
): {
  profile: LocalPrototypeProfile;
  campaign: LocalCampaignRecord;
} {
  const normalizedName = normalizeClinicName(clinicName);
  if (normalizedName.length === 0) {
    throw new Error("Clinic name is required.");
  }
  if (clinicNameExists(profile, normalizedName)) {
    throw new Error("That clinic name already exists in town.");
  }
  const campaign = createLocalCampaign(
    normalizedName,
    new Set(profile.campaigns.map((existing) => existing.campaignId)),
    now,
    campaignSeed,
    founder,
  );
  return {
    campaign,
    profile: {
      ...profile,
      activeCampaignId: campaign.campaignId,
      nextCampaignNumber: profile.nextCampaignNumber + 1,
      tutorialGuidanceByCampaign: {
        ...normalizeTutorialGuidanceRecords(profile.tutorialGuidanceByCampaign, profile.campaigns,
          profile.tutorialsEnabled, profile.tutorialDailyRoutineTipAcknowledgments),
        [campaign.campaignId]: { version: 2, mode: guidanceEnabled ? "guided" : "off", exposedTopicIds: [] },
      },
      campaigns: [...profile.campaigns, campaign],
    },
  };
}

export function normalizeClinicName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function clinicNameKey(value: string): string {
  return normalizeClinicName(value).toLocaleLowerCase();
}

export function clinicNameExists(
  profile: Pick<LocalPrototypeProfile, "campaigns">,
  value: string,
): boolean {
  const candidate = clinicNameKey(value);
  return profile.campaigns.some(
    (campaign) => clinicNameKey(campaign.name) === candidate,
  );
}

export function selectLocalCampaign(
  profile: LocalPrototypeProfile,
  campaignId: string,
): LocalPrototypeProfile {
  const campaign = profile.campaigns.find(
    (candidate) => candidate.campaignId === campaignId,
  );
  if (!campaign || campaign.status !== "resumable") {
    throw new Error("That clinic is not available to resume.");
  }
  return {
    ...profile,
    activeCampaignId: campaignId,
  };
}

export function archiveLocalCampaign(
  profile: LocalPrototypeProfile,
  campaignId: string,
): LocalPrototypeProfile {
  const campaign = profile.campaigns.find(
    (candidate) => candidate.campaignId === campaignId,
  );
  if (!campaign) {
    throw new Error("That clinic could not be found.");
  }
  return {
    ...profile,
    activeCampaignId:
      profile.activeCampaignId === campaignId
        ? null
        : profile.activeCampaignId,
    campaigns: profile.campaigns.map((candidate) =>
      candidate.campaignId === campaignId
        ? { ...candidate, status: "archived" as const }
        : candidate,
    ),
  };
}

export function restoreLocalCampaign(
  profile: LocalPrototypeProfile,
  campaignId: string,
): LocalPrototypeProfile {
  const campaign = profile.campaigns.find(
    (candidate) => candidate.campaignId === campaignId,
  );
  if (!campaign || campaign.status !== "archived") {
    throw new Error("That archived clinic could not be found.");
  }
  return {
    ...profile,
    activeCampaignId: campaignId,
    campaigns: profile.campaigns.map((candidate) =>
      candidate.campaignId === campaignId
        ? { ...candidate, status: "resumable" as const }
        : candidate,
    ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSafeTimestamp(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function nextJsonSeparator(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === "\\") index += 1;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") {
      if (depth === 0) return index;
      depth -= 1;
    } else if (depth === 0 && (character === "," || character === ":")) {
      return index;
    }
  }
  throw new Error("Invalid local profile JSON.");
}

/** The envelope has already passed JSON.parse. Copy only the rejected rows'
 * original text, including any unknown fields and their JSON representation. */
function readUnreadableRows(text: string, rejected: ReadonlySet<number>): string[] {
  let campaignsOffset = -1;
  let offset = text.indexOf("{") + 1;
  while (true) {
    const colon = nextJsonSeparator(text, offset);
    const end = nextJsonSeparator(text, colon + 1);
    if (JSON.parse(text.slice(offset, colon)) === "campaigns") campaignsOffset = colon + 1;
    if (text[end] === "}") break;
    offset = end + 1;
  }
  if (campaignsOffset < 0) throw new Error("Missing local campaign rows.");

  const rows: string[] = [];
  offset = text.indexOf("[", campaignsOffset) + 1;
  for (let index = 0; rows.length < rejected.size; index += 1) {
    const end = nextJsonSeparator(text, offset);
    if (rejected.has(index)) rows.push(text.slice(offset, end));
    if (text[end] === "]") break;
    offset = end + 1;
  }
  if (rows.length !== rejected.size) throw new Error("Missing unreadable local campaign rows.");
  return rows;
}

function parsePersistedProfile(serialized: string): {
  profile: LocalPrototypeProfile;
  unreadableRows: string[];
} {
  const candidate: unknown = JSON.parse(serialized);
  if (
    !isRecord(candidate) ||
    (candidate.schemaVersion !== 1 &&
      candidate.schemaVersion !== PROFILE_SCHEMA_VERSION) ||
    (candidate.activeCampaignId !== null &&
      typeof candidate.activeCampaignId !== "string") ||
    !Number.isSafeInteger(candidate.nextCampaignNumber) ||
    (candidate.nextCampaignNumber as number) < 1 ||
    !Array.isArray(candidate.campaigns)
  ) {
    throw new Error("Invalid local profile envelope.");
  }

  const campaigns: LocalCampaignRecord[] = [];
  const rejected = new Set<number>();

  for (const [index, rawCampaign] of candidate.campaigns.entries()) {
    try {
      if (
        !isRecord(rawCampaign) ||
        typeof rawCampaign.campaignId !== "string" ||
        typeof rawCampaign.name !== "string" ||
        rawCampaign.name.trim().length === 0 ||
        !isSafeTimestamp(rawCampaign.createdAtRealMs) ||
        !isSafeTimestamp(rawCampaign.updatedAtRealMs) ||
        (rawCampaign.status !== "active" &&
          rawCampaign.status !== "resumable" &&
          rawCampaign.status !== "archived") ||
        typeof rawCampaign.serializedState !== "string"
      ) {
        throw new Error("Invalid local campaign record.");
      }

      const state = deserializeGameState(rawCampaign.serializedState);
      if (state.campaignId !== rawCampaign.campaignId) {
        throw new Error("Campaign identity mismatch.");
      }
      const migratedStatus: LocalCampaignStatus =
        candidate.schemaVersion === 1
          ? "resumable"
          : rawCampaign.status === "archived"
            ? "archived"
            : "resumable";
      campaigns.push({
        campaignId: rawCampaign.campaignId,
        name: rawCampaign.name,
        createdAtRealMs: rawCampaign.createdAtRealMs,
        updatedAtRealMs: rawCampaign.updatedAtRealMs,
        status: migratedStatus,
        state,
      });
    } catch (error) {
      if (error instanceof RuntimeCatalogueRequired) throw error;
      rejected.add(index);
    }
  }

  const resumableCampaigns = campaigns.filter(
    (campaign) => campaign.status === "resumable",
  );
  const requestedActiveCampaign =
    candidate.activeCampaignId === null
      ? undefined
      : resumableCampaigns.find(
          (campaign) => campaign.campaignId === candidate.activeCampaignId,
        );
  const activeCampaign =
    candidate.activeCampaignId === null
      ? undefined
      : (requestedActiveCampaign ?? resumableCampaigns[0]);

  return {
    profile: {
      schemaVersion: PROFILE_SCHEMA_VERSION,
      activeCampaignId: activeCampaign?.campaignId ?? null,
      nextCampaignNumber: candidate.nextCampaignNumber as number,
      tutorialsEnabled:
        typeof candidate.tutorialsEnabled === "boolean"
          ? candidate.tutorialsEnabled
          : true,
      tutorialGuidanceByCampaign: normalizeTutorialGuidanceRecords(
        candidate.tutorialGuidanceByCampaign, campaigns,
        typeof candidate.tutorialsEnabled === "boolean" ? candidate.tutorialsEnabled : true,
        isRecord(candidate.tutorialDailyRoutineTipAcknowledgments)
          ? Object.fromEntries(Object.entries(candidate.tutorialDailyRoutineTipAcknowledgments)
            .filter(([, tips]) => Array.isArray(tips))) as Record<string, string[]> : {},
      ),
      tutorialIntroDismissedCampaignIds: Array.isArray(
        candidate.tutorialIntroDismissedCampaignIds,
      )
        ? Array.from(
            new Set(
              candidate.tutorialIntroDismissedCampaignIds.filter(
                (campaignId): campaignId is string =>
                  typeof campaignId === "string",
              ),
            ),
          )
        : [],
      tutorialDailyRoutineTipAcknowledgments: isRecord(
        candidate.tutorialDailyRoutineTipAcknowledgments,
      )
        ? Object.fromEntries(
            Object.entries(candidate.tutorialDailyRoutineTipAcknowledgments)
              .filter(([, value]) => Array.isArray(value))
              .map(([campaignId, value]) => [
                campaignId,
                Array.from(new Set((value as unknown[]).filter((tip): tip is string => typeof tip === "string"))),
              ]),
          )
        : {},
      tutorialDailyRoutinePauseByCampaign: normalizeRetiredTutorialPauses(candidate.tutorialDailyRoutinePauseByCampaign),
      campaigns,
      ...(Array.isArray(candidate.pendingUsageQuestions)
        ? { pendingUsageQuestions: parseQuestionUsageReceipts(candidate.pendingUsageQuestions) } : {}),
    },
    unreadableRows: rejected.size > 0 ? readUnreadableRows(serialized, rejected) : [],
  };
}

function migrateLegacySave(serializedState: string): LocalPrototypeProfile {
  const state = deserializeGameState(serializedState);
  const now = Date.now();
  const createdAtRealMs =
    state.createdAtRealMs > 0 ? state.createdAtRealMs : now;
  const campaign: LocalCampaignRecord = {
    campaignId: state.campaignId,
    name: "Clinic 1",
    createdAtRealMs,
    updatedAtRealMs: now,
    status: "resumable",
    state,
  };
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    activeCampaignId: campaign.campaignId,
    nextCampaignNumber: 2,
    tutorialsEnabled: true,
    tutorialIntroDismissedCampaignIds: [],
    tutorialDailyRoutineTipAcknowledgments: {},
    tutorialDailyRoutinePauseByCampaign: {},
    campaigns: [campaign],
    tutorialGuidanceByCampaign: normalizeTutorialGuidanceRecords(undefined, [campaign], true),
  };
}

export function getActiveCampaign(
  profile: LocalPrototypeProfile,
): LocalCampaignRecord | null {
  const activeCampaign = profile.campaigns.find(
    (campaign) => campaign.campaignId === profile.activeCampaignId,
  );
  return activeCampaign ?? null;
}

export function requireActiveCampaign(
  profile: LocalPrototypeProfile,
): LocalCampaignRecord {
  const activeCampaign = getActiveCampaign(profile);
  if (!activeCampaign) {
    throw new Error("The local profile has no active campaign.");
  }
  return activeCampaign;
}

export function loadPrototypeProfile(accountId: string | null = null): LoadedPrototypeProfile {
  const storageResult = getBrowserStorage();
  if (!storageResult.ok) {
    return {
      profile: createFreshProfile(),
      notice: describePrototypeStorageFailure(storageResult.failure),
    };
  }

  const { storage } = storageResult;
  const key = accountStorageKey(PROTOTYPE_PROFILE_KEY, accountId);
  let serializedProfile: string | null = null;
  try {
    serializedProfile = storage.getItem(key);
    if (serializedProfile !== null) {
      const { profile, unreadableRows } = parsePersistedProfile(serializedProfile);
      retainUnreadableRows(storage, key, unreadableRows);
      const skippedCampaignCount = unreadableRows.length;
      return {
        profile,
        ...(skippedCampaignCount > 0 ? { campaignReadNotice } : {}),
        notice:
          skippedCampaignCount === 0
            ? "Local campaigns restored."
            : `${skippedCampaignCount} incompatible local campaign${
                skippedCampaignCount === 1 ? " was" : "s were"
              } skipped; compatible campaigns were restored.`,
      };
    }

    unreadableProfiles.get(storage)?.delete(key);
    // Unowned prototype campaigns belong to no authenticated player. Preserve
    // them for the local fallback and the future explicit Beta 2 import.
    const legacySave = accountId === null
      ? storageResult.storage.getItem(LEGACY_PROTOTYPE_SAVE_KEY)
      : null;
    if (legacySave !== null) {
      const profile = migrateLegacySave(legacySave);
      const persisted = savePrototypeProfileResult(profile, accountId);
      return {
        profile,
        notice: persisted.ok
          ? "Existing local save migrated into the campaign list."
          : `Existing local save opened, but ${describePrototypeStorageFailure(persisted.failure)}`,
      };
    }

    const profile = createFreshProfile();
    const persisted = savePrototypeProfileResult(profile, accountId);
    return {
      profile,
      notice: persisted.ok
        ? "New clinic started."
        : `New clinic started, but ${describePrototypeStorageFailure(persisted.failure)}`,
    };
  } catch (error) {
    if (error instanceof RuntimeCatalogueRequired) throw error;
    let storageNotice = "";
    if (serializedProfile !== null) {
      retainUnreadableRows(storage, key, null);
      const failure = backupUnreadableProfile(storage, key, serializedProfile);
      if (failure) storageNotice = ` ${describePrototypeStorageFailure(failure)}`;
    }
    return {
      profile: createFreshProfile(),
      campaignReadNotice: campaignReadNotice + storageNotice,
      notice:
        "The local campaign data was incompatible, so a new clinic was started. Existing browser data was left untouched." + storageNotice,
    };
  }
}

export function savePrototypeProfile(
  profile: LocalPrototypeProfile,
  accountId: string | null = null,
): boolean {
  return savePrototypeProfileResult(profile, accountId).ok;
}

export function savePrototypeProfileResult(
  profile: LocalPrototypeProfile,
  accountId: string | null = null,
): PrototypeSaveResult {
  const storageResult = getBrowserStorage();
  if (!storageResult.ok) {
    return storageResult;
  }

  const { storage } = storageResult;
  const key = accountStorageKey(PROTOTYPE_PROFILE_KEY, accountId);
  const unreadableRows = unreadableProfiles.get(storage)?.get(key);

  let serialized: string;
  try {
    const persistedProfile: PersistedPrototypeProfile = {
      schemaVersion: PROFILE_SCHEMA_VERSION,
      activeCampaignId: profile.activeCampaignId,
      nextCampaignNumber: profile.nextCampaignNumber,
      tutorialsEnabled: profile.tutorialsEnabled,
      tutorialGuidanceByCampaign: normalizeTutorialGuidanceRecords(profile.tutorialGuidanceByCampaign,
        profile.campaigns, profile.tutorialsEnabled, profile.tutorialDailyRoutineTipAcknowledgments),
      tutorialIntroDismissedCampaignIds:
        profile.tutorialIntroDismissedCampaignIds,
      tutorialDailyRoutineTipAcknowledgments:
        profile.tutorialDailyRoutineTipAcknowledgments,
      tutorialDailyRoutinePauseByCampaign:
        profile.tutorialDailyRoutinePauseByCampaign,
      campaigns: profile.campaigns.map((campaign) => ({
        campaignId: campaign.campaignId,
        name: campaign.name,
        createdAtRealMs: campaign.createdAtRealMs,
        updatedAtRealMs: campaign.updatedAtRealMs,
        status: campaign.status,
        serializedState: serializeGameState(campaign.state),
      })),
      ...(accountId !== null && profile.pendingUsageQuestions?.length
        ? { pendingUsageQuestions: parseQuestionUsageReceipts(profile.pendingUsageQuestions) } : {}),
    };
    if (unreadableRows) {
      const { campaigns, ...metadata } = persistedProfile;
      const rows = [...campaigns.map(campaign => JSON.stringify(campaign)), ...unreadableRows];
      serialized = JSON.stringify(metadata).slice(0, -1) + ',"campaigns":[' + rows.join(",") + "]}";
    } else {
      serialized = JSON.stringify(persistedProfile);
    }
  } catch (error) {
    return {
      ok: false,
      failure: {
        ...storageFailure(error, "serialize"),
        category: "serialization",
      },
    };
  }

  try {
    if (unreadableRows === null) {
      // Check the current source before replacement. A prior backup failure
      // can recover on a later save when space or access is available.
      const unreadable = storage.getItem(key);
      if (unreadable !== null) {
        const failure = backupUnreadableProfile(storage, key, unreadable);
        if (failure) return { ok: false, failure };
      }
    }
    try { storage.setItem(key, serialized); }
    catch (error) {
      if (!isStorageQuotaError(error)) throw error;
      if (!reclaimOptionalStorage(storage)) throw error;
      storage.setItem(key, serialized);
    }
    if (unreadableRows === null) unreadableProfiles.get(storage)?.delete(key);
    return { ok: true, profileCharacters: serialized.length };
  } catch (error) {
    return {
      ok: false,
      failure: storageFailure(error, "write", serialized.length),
    };
  }
}

/** Clears only this account's campaigns, or the historical local keys for null. */
export function clearPrototypeCampaignStorage(accountId: string | null = null): PrototypeResetResult {
  const storageResult = getBrowserStorage();
  if (!storageResult.ok) {
    return storageResult;
  }
  let firstFailure: PrototypeStorageFailure | null = null;
  try {
    const key = accountStorageKey(PROTOTYPE_PROFILE_KEY, accountId);
    storageResult.storage.removeItem(key);
    unreadableProfiles.get(storageResult.storage)?.delete(key);
  } catch (error) {
    firstFailure = storageFailure(error, "remove");
  }
  try {
    if (accountId === null) storageResult.storage.removeItem(LEGACY_PROTOTYPE_SAVE_KEY);
  } catch (error) {
    firstFailure ??= storageFailure(error, "remove");
  }
  return firstFailure ? { ok: false, failure: firstFailure } : { ok: true };
}

/** Keeps page-exit/autosave writers from recreating campaigns after reset. */
export function createPrototypeCampaignWriteGate(accountId: string | null = null): PrototypeCampaignWriteGate {
  let suppressed = false;
  return {
    save: (profile) => {
      if (suppressed) {
        return {
          ok: false,
          failure: {
            category: "unavailable",
            operation: "write",
            name: "CampaignWritesSuppressed",
            message: "Campaign writes were disabled after local campaigns were cleared.",
          },
        };
      }
      return savePrototypeProfileResult(profile, accountId);
    },
    suppress: () => {
      suppressed = true;
    },
    isSuppressed: () => suppressed,
  };
}
