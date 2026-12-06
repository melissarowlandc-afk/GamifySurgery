import { useRemodelBlueprint } from "./useRemodelBlueprint";
import { roomRemodelSelectionReason } from "./roomRemodelSelection";
import type { RemodelBlueprintView } from "./remodelBlueprint";
import type { FacilityRemodelGhost } from "../facility/types";
import { SessionActions, type SessionActionResult } from "./sessionActions";
import { bindVisibleInterval } from "../mobile/performance/visibleInterval";
import { learningReviewCount } from "./learningReviewCount";
import { startFacilityClock } from "./facilityClock";
import { LocalProfileJournal } from "./localProfileJournal";
import { cloudCheckDeadline } from "./cloud/checkDeadline";
import { problemDiagnostics, showCommandProblem } from "../diagnostics/problemDiagnostics";
import { getBuildAccessWarning, getRoomAccessWarning, presentActionRejection } from "../ui/roomAccessFeedback";
import { useLoadingFlow } from "../ui/LoadingFlowContext";
import { questionReviewContext } from "./questionReviewContext";
import type { SubmitQuestionReviewFlag } from "./questionReviewFlags";
import {
  PROTOTYPE_ALERT_DEFINITIONS,
  isPrototypeEventSuppressedFromPlayerFeed,
  type PrototypeAlertCategory,
  type PrototypeAlertPriority,
} from "@gamify-surgery/balance-config";
import {
  PROTOTYPE_DOMAIN_CONTEXT,
  SECOND_TUTORIAL_ENCOUNTER_ID,
  TUTORIAL_ENCOUNTER_ID,
  gameReducer,
  getCurrentQuestion,
  getBuildExitAccessValidation,
  getFacilityAccessValidation,
  getRoomDefinition,
  getStaffRoleDefinition,
  getDefaultDoorOffset,
  getRotatedFootprint,
  type CardinalDirection,
  type GameCommand,
  type GameState,
  type GridPoint,
  type LevelThreeBreakSeatId,
  type OperationReceipt,
  type RoomOrientation,
  type SimulationSpeed,
} from "@gamify-surgery/game-domain";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { FacilityCameraView } from "../facility";
import { getInitialFacilityCamera } from "../facility/defaultCamera";
import { getApprovedPlacementOrientations } from "../facility/roomVisualLayout";
import {
  bindFacilityCameraPreferenceLifecycle,
  createFacilityCameraPreferenceSession,
  type FacilityCameraPreferenceSession,
} from "./facilityCameraPreference";
import {
  loadPrototypeProfile,
  requireActiveCampaign,
  clearPrototypeCampaignStorage,
  createPrototypeCampaignWriteGate,
  describePrototypeStorageFailure,
  selectLocalCampaign,
  type LoadedPrototypeProfile,
  type LocalPrototypeProfile,
  type PrototypeSaveResult,
} from "./prototypeStorage";
import {
  createTutorialStepView,
  isClinicControlsTutorialStepId,
  type TutorialActionId,
  type TutorialStepView,
} from "./tutorialViewModels";
import {
  cancelPrototypeAutosaveTask,
  requestPrototypeAutosaveTask,
  shouldPersistPrototypeCommand,
  type PrototypeAutosaveTask,
} from "./prototypeAutosave";
import {
  loadQuestionReviewFlags,
  loadArchivedQuestionReviewFlags,
  mergeQuestionReviewFlags,
  recordQuestionReviewFlag,
  saveQuestionReviewFlagsDurably,
  setQuestionReviewFlagStatus,
  type QuestionReviewFlag,
  type QuestionReviewFlagStatus,
} from "./questionReviewFlags";
import { reclaimAuxiliaryStorage } from "./storagePressure";
import { getChartFeedbackAcknowledgmentCommand } from "./chartCloseBehavior";
import { getDailyRoutinePauseTransition, isDailyRoutineTipId } from "./dailyRoutineTutorialPause";
import { describeBuildUndoAction } from "./buildModePresentation";
import { describeFacilityCharacter } from "./characterActivityPresentation";
import type { DescribeCharacterRequest } from "../facility/types";
import type { ClinicAlertAction, ClinicAlertActionResult } from "../ui/types";
import { clinicAlertCommand, getClinicAlertActionProblem } from "./clinicAlertActions";
import { canApplyStaffCatchUp } from "./staffWelfareView";
import { clearRecoveredSaveNotices } from "./clinicSaveNotices";
import { getCampaignTutorialGuidance } from "./tutorialGuidance";
import { getTutorialTickIntervalMs } from "./tutorialTiming";
import { previewMobileDoor, previewMobileHallway, previewMobilePlacement } from "../mobile/build/buildSession";
import type { MobileBuildActions } from "../mobile/build/types";
import { useAuthAccountId } from "../auth/AuthAccountContext";
import { trimMobileBuildHistory } from "../mobile/performance/buildHistory";
import { useUsageTracking } from "../playtime/UsageProvider";
import { useCompetitionSubmission } from "../competition/useCompetition";
import { isFirstScoredAnswer } from "../playtime/scoredQuestionUsage";
import { boundUsageReceipts, type QuestionUsageReceipt } from "../playtime/usageTypes";
import { CloudGameSession, cloudCampaignMetadata } from "./cloud/gameSession";
import type { CloudSyncView } from "./cloud/coordinator";
import { useCloudAccount } from "./cloud/CloudAccount";

type GameCommandInput = {
  [CommandType in GameCommand["type"]]: Omit<
    Extract<GameCommand, { type: CommandType }>,
    "operationId"
  >;
}[GameCommand["type"]];

function showCloudActionRefusal(cloud: CloudGameSession, savingMessage: string): string {
  const canExecute = cloud.canExecuteAction;
  const message = canExecute ? "That action could not be completed. Try again." : savingMessage;
  showCommandProblem(message, canExecute ? "error" : "rejection");
  return message;
}

interface ExecuteOptions {
  clockPulse?: boolean;
  /** Only a confirmed phone hallway stroke defers intermediate saves. */
  deferPersistence?: boolean;
  announceReceipt?: boolean;
  announceEvents?: boolean;
  announcementOverride?: string;
}

export interface PrototypeSession {
  localPreparation: "checking" | "ready" | "failed";
  /** Explicit B2.4 binding only; existing callers stay entirely local. */
  cloudSession: CloudGameSession | null;
  cloudSyncView: CloudSyncView | null;
  saveCloudAndClose: (() => Promise<boolean>) | null;
  mobileBuildActions: MobileBuildActions;
  profile: LocalPrototypeProfile;
  state: GameState;
  campaigns: CampaignSummary[];
  tutorialsEnabled: boolean;
  tutorialTargetEncounterId: string | null;
  tutorialStep: TutorialStepView | null;
  selectedRoomDefinitionId: string | null;
  selectedRoomInstanceId: string | null;
  placementOrientation: RoomOrientation;
  buildMode: boolean;
  managementMode: boolean;
  buildUndoCount: number;
  /** What Undo would reverse, e.g. "Upgrade Waiting Room A (+$170 back)". */
  buildUndoLabel: string | null;
  /** Set while an existing room is being moved with the placement tool. */
  movingRoomInstanceId: string | null;
  remodelBlueprint: RemodelBlueprintView;
  remodelGhosts: readonly FacilityRemodelGhost[];
  buildExitBlockedReason: string | null;
  buildExitBlockedIssues: string[];
  facilityCamera: FacilityCameraView;
  summaryVisible: boolean;
  announcement: string;
  systemNotices: PrototypeSystemNotice[];
  runClinicAlertAction: (action: ClinicAlertAction) => SessionActionResult<ClinicAlertActionResult>;
  questionReviewFlags: QuestionReviewFlag[];
  togglePause: () => void;
  setSimulationSpeed: (speed: SimulationSpeed) => void;
  openPatient: (encounterId: string) => void;
  openEmployeeDiscussion: (discussionId: string) => void;
  closeEmployeeDiscussion: () => void;
  answerEmployeeDiscussion: (choiceId: string) => void;
  acknowledgeEmployeeDiscussion: () => void;
  fileEmployeeDiscussion: () => void;
  closeChart: () => void;
  submitAnswer: (choiceId: string) => void;
  flagQuestionForReview: SubmitQuestionReviewFlag;
  setQuestionReviewStatus: (
    flagId: string,
    status: QuestionReviewFlagStatus,
  ) => void;
  acknowledgeTerminalFeedback: () => void;
  toggleSummary: () => void;
  fileChart: () => void;
  beginPlacement: (roomDefinitionId: string) => void;
  cancelPlacement: () => void;
  rotatePlacement: () => void;
  placeRoom: (
    tileX: number,
    tileY: number,
    orientation?: RoomOrientation,
  ) => SessionActionResult<boolean>;
  enterBuildMode: () => void;
  exitBuildMode: () => void;
  enterManagementMode: () => void;
  exitManagementMode: () => void;
  selectRoom: (roomInstanceId: string) => void;
  sellSelectedRoom: (roomId: string, saleConfirmationToken?: string) => void;
  upgradeSelectedRoom: () => void;
  /** One-click upgrade for any built room (My Rooms tab). */
  upgradeRoom: (roomId: string) => void;
  beginMoveSelectedRoom: () => void;
  placeDoor: (
    roomId: string,
    side: CardinalDirection,
    offset: number,
  ) => void;
  removeDoor: (doorId: string) => void;
  undoBuildAction: () => void;
  setFacilityCamera: (camera: FacilityCameraView) => void;
  hireStaff: (staffRoleDefinitionId: string) => void;
  trainEmployee: (employeeId: string) => void;
  decreaseEmployeeSalary: (employeeId: string) => void;
  increaseEmployeeSalary: (employeeId: string, catchUpSalary?: number) => void;
  fireEmployee: (employeeId: string) => void;
  collectLitter: (litterId: string) => void;
  refillWaterCooler: () => void;
  seatFounderAtFrontDesk: () => SessionActionResult<boolean>;
  seatFounderInChair: (roomInstanceId: string, location: GridPoint, seatId?: string) => SessionActionResult<boolean>;
  /** Map info box text for a clicked character; reads live state only. */
  describeCharacter: DescribeCharacterRequest;
  praiseEmployee: (employeeId: string) => void;
  moveFounder: (destination: GridPoint) => SessionActionResult<boolean>;
  levelUp: () => void;
  bookInspection: () => void;
  cancelInspection: () => void;
  finishReportOpen: boolean;
  openFinishReport: () => void;
  closeFinishReport: () => void;
  fastForward: () => void;
  advanceTutorialResult: () => void;
  addMoney: () => void;
  runEmergencyGlp1Consultation: () => void;
  setAdvertisingLevel: (level: number) => void;
  setServiceAppointmentsEnabled: (enabled: boolean) => void;
  startLaboratoryProcessing: () => void;
  switchCampaign: (campaignId: string) => void;
  openTutorialPatient: () => void;
  dismissTutorialIntro: () => void;
  performTutorialAction: (actionId: TutorialActionId) => void;
  setTutorialsEnabled: (enabled: boolean) => void;
  setReferencePauseLocked: (locked: boolean) => void;
  recordTutorialTopicExposure: (topicIds: readonly string[]) => void;
  saveAndPause: () => PrototypeSaveResult;
  saveAndPauseDurably: () => Promise<PrototypeSaveResult>;
  saveForFirstShiftReplay: () => LocalPrototypeProfile | null;
  clearLocalCampaigns: () => boolean;
}

export interface PrototypeSystemNotice {
  targetType?: "save";
  id: string;
  definitionId: string;
  priority: PrototypeAlertPriority;
  category: PrototypeAlertCategory;
  showAttentionMarker: boolean;
  title: string;
  message: string;
  timeLabel: string;
  sortKey: number;
  persistent: boolean;
}

/**
 * System notices share the player feed with domain events. Keep routine
 * lifecycle receipts out of the stored ticker queue, while preserving save
 * failures and future system warnings unless the catalog explicitly opts out.
 */
export function shouldStoreSystemNotice(definitionId: string): boolean {
  return !isPrototypeEventSuppressedFromPlayerFeed(
    "system_notice",
    definitionId,
  );
}

export interface CampaignSummary {
  campaignId: string;
  name: string;
  createdAtRealMs: number;
  facilityLevel: number;
  fsrsReviewCount: number;
  active: boolean;
  status: "resumable" | "archived";
}

function createSessionId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `ui.${crypto.randomUUID()}`;
  }
  return `ui.${Date.now().toString(36)}`;
}

function nextInstanceId(prefix: string, existingIds: readonly string[]): string {
  const used = new Set(existingIds);
  let sequence = existingIds.length + 1;
  let candidate = `${prefix}.${sequence}`;
  while (used.has(candidate)) {
    sequence += 1;
    candidate = `${prefix}.${sequence}`;
  }
  return candidate;
}

function facilityTimeLabel(tick: number): string {
  const clock = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.clock;
  const minutesPerDay =
    (clock.dayEndHour - clock.dayStartHour) * 60;
  const day = Math.floor(tick / minutesPerDay) + 1;
  const minuteOfDay = tick % minutesPerDay;
  const hour24 =
    clock.dayStartHour + Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `Day ${day}, ${hour12}:${minute
    .toString()
    .padStart(2, "0")} ${hour24 >= 12 ? "PM" : "AM"}`;
}

function alertDefinition(definitionId: string) {
  return PROTOTYPE_ALERT_DEFINITIONS.find(
    (definition) => definition.id === definitionId,
  );
}

export function usePrototypeSession(
  initialLoadedProfile?: LoadedPrototypeProfile,
  cloudSession?: CloudGameSession,
  cloudPresentationCovered = false,
): PrototypeSession {
  // Captured for this mounted session; old cleanup/autosave writers can never
  // start saving under another account when AuthGate remounts its provider.
  const accountId = useRef(useAuthAccountId()).current;
  const cloud = useRef(cloudSession ?? null).current;
  const actions = useRef(new SessionActions(Boolean(cloud?.usesOperationalEngine))).current;
  cloud?.bindCommandActions(actions);
  // A router-owned open keeps the old projection mounted for recovery. Its
  // timers/events must not start a second reopen or upload against that check.
  // Keep the subscription and durability owner; do not dispose accepted bytes.
  const cloudPresentationCoveredRef = useRef(cloudPresentationCovered);
  cloudPresentationCoveredRef.current = cloudPresentationCovered;
  const cloudAccount = useCloudAccount();
  if (cloud && (!initialLoadedProfile || accountId === null || cloud.coordinator.scope.accountId !== accountId ||
    cloud.coordinator.scope.campaignId !== initialLoadedProfile.profile.activeCampaignId)) {
    throw new Error("A cloud session requires its verified, account-bound campaign profile.");
  }
  const usage = useUsageTracking();
  const cloudUsageRef = useRef(usage);
  cloudUsageRef.current = usage;
  const cloudBindingGenerationRef = useRef(0);
  const loadedRef = useRef<ReturnType<typeof loadPrototypeProfile> | null>(
    null,
  );
  if (loadedRef.current === null) {
    loadedRef.current = initialLoadedProfile ?? loadPrototypeProfile(accountId);
  }

  const [profile, setProfile] = useState<LocalPrototypeProfile>(
    loadedRef.current.profile,
  );
  const profileRef = useRef(profile);
  const [state, setState] = useState<GameState>(
    cloud?.state ?? requireActiveCampaign(loadedRef.current.profile).state,
  );
  const stateRef = useRef(state);
  const localJournalRef = useRef<LocalProfileJournal | null>(null);
  const localJournalOpeningRef = useRef<Promise<LocalProfileJournal> | null>(null);
  const localJournalGenerationRef = useRef(0);
  const localJournalBindingRef = useRef(0);
  const localJournalRequired = !cloud && typeof indexedDB !== "undefined";
  const [localPreparation, setLocalPreparation] = useState<"checking" | "ready" | "failed">(localJournalRequired ? "checking" : "ready");
  const guidanceContextRef = useRef<{ blockedTopicIds: readonly string[]; attentionBlocked: boolean }>({blockedTopicIds: [], attentionBlocked: false});
  const [
    selectedRoomDefinitionId,
    setSelectedRoomDefinitionId,
  ] = useState<string | null>(null);
  const [selectedRoomInstanceId, setSelectedRoomInstanceId] =
    useState<string | null>(null);
  const [placementOrientation, setPlacementOrientation] =
    useState<RoomOrientation>(0);
  const [buildMode, setBuildMode] = useState(false);
  const [managementMode, setManagementMode] = useState(false);
  const [finishReportOpen, setFinishReportOpen] = useState(false);
  const finishReportOpenRef = useRef(false);
  const resumeAfterFinishRef = useRef(false);
  const [referencePauseLocked, setReferencePauseLocked] = useState(false);
  const [movingRoomInstanceId, setMovingRoomInstanceId] =
    useState<string | null>(null);
  const [buildUndoCount, setBuildUndoCount] = useState(0);
  const [buildUndoLabel, setBuildUndoLabel] = useState<string | null>(null);
  const [buildExitBlockedReason, setBuildExitBlockedReason] =
    useState<string | null>(null);
  const [buildExitBlockedIssues, setBuildExitBlockedIssues] =
    useState<string[]>([]);
  const buildHistoryRef = useRef<GameState[]>([]);
  const mobileHallwayBatchRef = useRef(false);
  const mobileBuildHistoryLimitRef = useRef(false);
  const buildHistoryLabelsRef = useRef<string[]>([]);
  const setMobileBuildHistoryLimit = useCallback((enabled: boolean) => {
    mobileBuildHistoryLimitRef.current = enabled;
    if (enabled) {
      trimMobileBuildHistory(buildHistoryRef.current, buildHistoryLabelsRef.current);
      setBuildUndoCount(buildHistoryRef.current.length);
      setBuildUndoLabel(buildHistoryLabelsRef.current.at(-1) ?? null);
    }
  }, []);
  const cameraPreferencesRef = useRef<FacilityCameraPreferenceSession | null>(null);
  if (cameraPreferencesRef.current === null) {
    cameraPreferencesRef.current = createFacilityCameraPreferenceSession();
  }
  const [facilityCamera, setFacilityCameraView] = useState<FacilityCameraView>(() => {
    const campaign = requireActiveCampaign(loadedRef.current!.profile);
    return cameraPreferencesRef.current!.restore(campaign.campaignId,
      getInitialFacilityCamera(campaign.state));
  });
  const setFacilityCamera = useCallback((camera: FacilityCameraView) => {
    if (cameraPreferencesRef.current!.change(stateRef.current.campaignId, camera)) {
      setFacilityCameraView({ ...camera });
    }
  }, []);
  useEffect(() => bindFacilityCameraPreferenceLifecycle(
    cameraPreferencesRef.current!, window, document,
  ), []);
  const preBuildPausedRef = useRef(true);
  const preManagementPausedRef = useRef(true);
  const [summaryVisible, setSummaryVisible] = useState(false);
  const [acknowledgedTutorialStepIds, setAcknowledgedTutorialStepIds] =
    useState<ReadonlySet<string>>(() =>
      new Set(
        (loadedRef.current!.profile.tutorialDailyRoutineTipAcknowledgments[
          requireActiveCampaign(loadedRef.current!.profile).campaignId
        ] ?? []).map(
          (tipId) => `${requireActiveCampaign(loadedRef.current!.profile).campaignId}:${tipId}`,
        ),
      ),
    );
  const facilityHeartbeatRef = useRef({ tick: stateRef.current.facilityTick, at: Date.now() });
  const [announcement, setAnnouncement] = useState(loadedRef.current.notice);
  useEffect(() => { showCommandProblem(null); }, [cloud]);
  useEffect(() => {
    return problemDiagnostics.source("facility", () => {
      const current = stateRef.current;
      return { tick: current.facilityTick, paused: current.paused, speed: current.simulationSpeed,
        lastTickAt: facilityHeartbeatRef.current.at, tickAge: Date.now() - facilityHeartbeatRef.current.at, finishReportOpen: finishReportOpenRef.current };
    });
  }, [cloud]);

  const [systemNotices, setSystemNotices] = useState<
    PrototypeSystemNotice[]
  >(() => {
    const initialState = requireActiveCampaign(
      loadedRef.current!.profile,
    ).state;
    const isNewCampaign = loadedRef.current!.notice.startsWith("New clinic");
    const definitionId = isNewCampaign
      ? "alert.system.campaign-created"
      : "alert.system.campaign-restored";
    const definition = alertDefinition(definitionId);
    const initialNotice: PrototypeSystemNotice = {
      id: `system.initial.${initialState.campaignId}`,
      definitionId,
      priority: definition?.priority ?? "informational",
      category: definition?.category ?? "success",
      showAttentionMarker:
        definition?.showAttentionMarker ?? false,
      title:
        definition?.titleTemplate ??
        (isNewCampaign ? "New campaign" : "Campaign restored"),
      message: loadedRef.current!.notice,
      timeLabel: facilityTimeLabel(initialState.facilityTick),
      sortKey: initialState.facilityTick + 0.01,
      persistent: false,
    };
    return shouldStoreSystemNotice(definitionId)
      ? [initialNotice]
      : [];
  });
  const [questionReviewFlags, setQuestionReviewFlags] = useState<
    QuestionReviewFlag[]
  >(() => loadQuestionReviewFlags(undefined, accountId));
  const questionReviewFlagsRef = useRef(questionReviewFlags);
  const reviewFlagsLiveRef = useRef(true);
  useEffect(() => {
    reviewFlagsLiveRef.current = true;
    void loadArchivedQuestionReviewFlags(accountId).then(archived => {
      if (!reviewFlagsLiveRef.current || !archived.length) return;
      const merged = mergeQuestionReviewFlags(archived, questionReviewFlagsRef.current);
      questionReviewFlagsRef.current = merged; setQuestionReviewFlags(merged);
    });
    void reclaimAuxiliaryStorage(undefined, true);
    return () => { reviewFlagsLiveRef.current = false; };
  }, [accountId]);
  const [documentVisible, setDocumentVisible] = useState(
    () =>
      typeof document === "undefined" ||
      document.visibilityState === "visible",
  );
  const sessionIdRef = useRef(createSessionId());
  const sequenceRef = useRef(0);
  const lastCommandReceiptRef = useRef<OperationReceipt | undefined>(undefined);
  const systemNoticeSequenceRef = useRef(0);
  const saveWarningShownRef = useRef(false);
  const lastSaveSucceededRef = useRef(true);
  const lastSaveResultRef = useRef<PrototypeSaveResult>({
    ok: true,
    profileCharacters: 0,
  });
  const campaignWriteGateRef = useRef(createPrototypeCampaignWriteGate(accountId));
  const pendingAutosaveProfileRef =
    useRef<LocalPrototypeProfile | null>(null);
  const autosaveTaskRef = useRef<PrototypeAutosaveTask | null>(null);
  const promotingUsageRef = useRef(false);
  const durableUsageQuestionsRef = useRef<QuestionUsageReceipt[]>(loadedRef.current.profile.pendingUsageQuestions ?? []);

  const promoteCommittedQuestions = useCallback(() => {
    const receipts = durableUsageQuestionsRef.current;
    if (!usage || !receipts.length || promotingUsageRef.current) return;
    promotingUsageRef.current = true;
    try {
      if (usage.commitQuestions(receipts)) {
        // The durable outbox now owns these IDs. A crash before the next profile
        // write replays the same IDs; trusted ingestion contributes zero twice.
        durableUsageQuestionsRef.current = [];
        const promoted = new Set(receipts.map((receipt) => receipt.receipt_id));
        const strip = (current: LocalPrototypeProfile): LocalPrototypeProfile => ({ ...current,
          pendingUsageQuestions: current.pendingUsageQuestions?.filter((receipt) => !promoted.has(receipt.receipt_id)) });
        profileRef.current = strip(profileRef.current);
        if (pendingAutosaveProfileRef.current) pendingAutosaveProfileRef.current = strip(pendingAutosaveProfileRef.current);
      }
    } finally { promotingUsageRef.current = false; }
  }, [usage]);

  useEffect(() => {
    // Only the persisted staging field is recovered; old FSRS history is zero.
    promoteCommittedQuestions();
    return usage?.subscribe(promoteCommittedQuestions);
  }, [promoteCommittedQuestions, usage]);

  useEffect(() => {
    usage?.setGame({ campaignId: state.campaignId, paused: state.paused, finishReportOpen });
  }, [usage, state.campaignId, state.paused, finishReportOpen]);

  useEffect(() => () => usage?.setGame({ campaignId: null, paused: true, finishReportOpen: false }), [usage]);

  const publishSystemNotice = useCallback(
    (
      definitionId: string,
      messageOverride?: string,
      titleOverride?: string,
      showInFeed = shouldStoreSystemNotice(definitionId),
    ) => {
      const definition = alertDefinition(definitionId);
      const facilityTick = stateRef.current.facilityTick;
      const message =
        messageOverride ??
        definition?.bodyTemplate ??
        "The clinic state changed.";
      const notice: PrototypeSystemNotice = {
        id: `system.notice.${++systemNoticeSequenceRef.current}`,
        definitionId,
        priority: definition?.priority ?? "informational",
        category: definition?.category ?? "success",
        showAttentionMarker:
          definition?.showAttentionMarker ?? false,
        title:
          titleOverride ??
          definition?.titleTemplate ??
          "Clinic update",
        message,
        timeLabel: facilityTimeLabel(facilityTick),
        sortKey:
          facilityTick + systemNoticeSequenceRef.current / 10_000,
        persistent: definition?.persistent ?? false,
        ...(definitionId === "alert.system.save-failed" ? { targetType: "save" as const } : {}),
      };
      setSystemNotices((current) => {
        const withoutResolvedSaveFailure =
          definitionId === "alert.system.saved"
            ? current.filter(
                (item) =>
                  item.definitionId !== "alert.system.save-failed",
              )
            : current;
        const consolidated = notice.persistent
          ? withoutResolvedSaveFailure.filter(
              (item) => item.definitionId !== definitionId,
            )
          : withoutResolvedSaveFailure;
        return showInFeed
          ? [...consolidated.slice(-19), notice]
          : consolidated;
      });
      setAnnouncement(message);
    },
    [],
  );

  const loadingFlow = useLoadingFlow();
  const campaignReadNotice = cloud ? undefined : loadedRef.current.campaignReadNotice;
  const reportedCampaignReadNotice = useRef(false);
  useEffect(() => {
    if (!campaignReadNotice || localPreparation !== "ready" || reportedCampaignReadNotice.current) return;
    const report = () => {
      reportedCampaignReadNotice.current = true;
      publishSystemNotice("alert.system.campaign-restored", campaignReadNotice, "Device saves", true);
    };
    if (!loadingFlow?.getSnapshot().active) {
      report();
      return;
    }
    const unsubscribe = loadingFlow.subscribe(() => {
      if (loadingFlow.getSnapshot().active) return;
      unsubscribe();
      report();
    });
    return () => { unsubscribe(); };
  }, [campaignReadNotice, loadingFlow, localPreparation, publishSystemNotice]);

  const cancelScheduledAutosave = useCallback(() => {
    if (autosaveTaskRef.current !== null) {
      cancelPrototypeAutosaveTask(window, autosaveTaskRef.current);
      autosaveTaskRef.current = null;
    }
  }, []);

  useCompetitionSubmission(state, cloud?.metadata.name ?? profile.campaigns.find(campaign => campaign.campaignId === state.campaignId)?.name ?? "", change => {
    if (stateRef.current.campaignId === change.campaignId) {
      publishSystemNotice("alert.system.competition-rank", change.message, "Clinic Competition");
    }
  });

  const attemptSaveProfile = useCallback(
    (nextProfile: LocalPrototypeProfile): PrototypeSaveResult => {
      if (cloud) {
        cloud.updateMetadata(cloudCampaignMetadata(nextProfile));
        return { ok: false, failure: { category: "unavailable", operation: "write", name: "CloudConfirmationRequired",
          message: "Account save is pending. Wait for account confirmation before closing." } };
      }
      const result = campaignWriteGateRef.current.save(nextProfile);
      lastSaveResultRef.current = result;
      lastSaveSucceededRef.current = result.ok;
      if (result.ok) {
        const journal = localJournalRef.current;
        if (journal && journal.campaignId === nextProfile.activeCampaignId && !campaignWriteGateRef.current.isSuppressed()) {
          try { journal.record(nextProfile); } catch (error) { problemDiagnostics.error("local-journal-metadata", error); }
        }
        durableUsageQuestionsRef.current = nextProfile.pendingUsageQuestions ?? [];
        promoteCommittedQuestions();
        // A later verified write makes the previous warning stale and allows
        // a distinct future failure to be reported again.
        saveWarningShownRef.current = false;
        setSystemNotices(clearRecoveredSaveNotices);
      }
      return result;
    },
    [cloud, promoteCommittedQuestions],
  );

  const makeLocalJournal = useCallback((nextProfile: LocalPrototypeProfile) => LocalProfileJournal.create(nextProfile, accountId, error => {
      problemDiagnostics.error("local-journal", error);
      lastSaveSucceededRef.current = false;
      showCommandProblem("Device saving needs attention. Keep the app open and send a problem report.");
    }, questions => {
      lastSaveSucceededRef.current = !localJournalRef.current?.dirty;
      lastSaveResultRef.current = { ok: true, profileCharacters: 0 };
      durableUsageQuestionsRef.current = questions; promoteCommittedQuestions();
    }), [accountId, promoteCommittedQuestions]);
  useEffect(() => {
    if (!localJournalRequired) return;
    setLocalPreparation("checking");
    const generation = ++localJournalGenerationRef.current, binding = ++localJournalBindingRef.current;
    localJournalOpeningRef.current ??= makeLocalJournal(profileRef.current);
    void localJournalOpeningRef.current.then(journal => {
      if (localJournalGenerationRef.current !== generation) return;
      localJournalRef.current = journal; journal.record(profileRef.current); showCommandProblem(null); setLocalPreparation("ready");
    }).catch(error => { if (localJournalGenerationRef.current !== generation) return; setLocalPreparation("failed"); problemDiagnostics.error("local-journal-open", error); showCommandProblem("Device saving could not start. Keep the app open and send a problem report."); });
    const stopTimer = bindVisibleInterval(window, document, () => {
      if (document.visibilityState !== "hidden") void localJournalRef.current?.compact();
    }, 1_000);
    return () => {
      stopTimer();
      queueMicrotask(() => {
        if (localJournalBindingRef.current === binding) void localJournalOpeningRef.current?.then(async journal => {
          await journal.durable(); journal.stop();
        }).catch(error => problemDiagnostics.error("local-journal-stop", error));
      });
    };
  }, [localJournalRequired, makeLocalJournal]);

  const stageActiveState = useCallback((nextState: GameState) => {
    const now = Date.now();
    const nextProfile: LocalPrototypeProfile = {
      ...profileRef.current,
      campaigns: profileRef.current.campaigns.map((campaign) =>
        campaign.campaignId === profileRef.current.activeCampaignId
          ? {
              ...campaign,
              updatedAtRealMs: now,
              state: nextState,
            }
          : campaign,
      ),
    };
    profileRef.current = nextProfile;
    // If an idle checkpoint is already queued, keep its snapshot current. A
    // busy frame may defer the callback for another minute or two, and saving
    // the latest staged tick is both safer and no more expensive.
    if (pendingAutosaveProfileRef.current !== null) {
      pendingAutosaveProfileRef.current = nextProfile;
    }
    return nextProfile;
  }, []);

  const persistActiveState = useCallback((nextState: GameState): boolean => {
    cancelScheduledAutosave();
    pendingAutosaveProfileRef.current = null;
    const nextProfile = stageActiveState(nextState);
    setProfile(nextProfile);
    if (cloud) return false;
    if (localJournalRef.current) {
      localJournalRef.current.record(nextProfile); lastSaveSucceededRef.current = false;
      void localJournalRef.current.durable(); return false;
    }
    return attemptSaveProfile(nextProfile).ok;
  }, [attemptSaveProfile, cancelScheduledAutosave, cloud, stageActiveState]);

  useEffect(() => {
    if (!cloud) return;
    const generation = ++cloudBindingGenerationRef.current;
    const sync = () => {
      const next = cloud.state;
      if (next.facilityTick !== facilityHeartbeatRef.current.tick) facilityHeartbeatRef.current = { tick: next.facilityTick, at: Date.now() };
      const changed = stateRef.current !== next;
      stateRef.current = next;
      setState(next);
      if (changed) setProfile(stageActiveState(next)); else setProfile(current => ({ ...current }));
      cloudUsageRef.current?.setGame({ campaignId: next.campaignId, paused: next.paused || !cloud.canExecute, finishReportOpen: finishReportOpenRef.current });
    };
    const unsubscribe = cloud.subscribe(sync);
    const stopTimer = bindVisibleInterval(window, document, () => { if (!cloudPresentationCoveredRef.current && document.visibilityState !== "hidden") void cloud.pulse(); }, 1_000);
    const focus = () => {
      const visible = document.visibilityState !== "hidden"; setDocumentVisible(visible);
      if (visible && !cloudPresentationCoveredRef.current) void cloud.foreground();
    };
    const online = () => {
      const visible = document.visibilityState !== "hidden"; setDocumentVisible(visible);
      if (visible && !cloudPresentationCoveredRef.current) void cloud.foreground(true);
    };
    const offline = () => { cloud.coordinator.markOffline(); };
    window.addEventListener("focus", focus);
    window.addEventListener("pageshow", focus);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    document.addEventListener("resume", focus);
    sync();
    if (cloud.coordinator.reconnectsAutomatically && !cloud.canExecute && !cloud.needsReload) void cloud.reconnect();
    return () => {
      unsubscribe(); stopTimer(); window.removeEventListener("focus", focus);
      window.removeEventListener("pageshow", focus); window.removeEventListener("online", online); window.removeEventListener("offline", offline);
      document.removeEventListener("resume", focus);
      // React StrictMode may immediately bind the same owner again.
      // Do not revoke a checked lease for that synchronous rebind. Real
      // disposal below fences commands; navigation pauses before durability.
      queueMicrotask(() => { if (cloudBindingGenerationRef.current === generation) cloud.dispose(); });
    };
  }, [cloud, stageActiveState]);

  useEffect(() => {
    if (cloud || !cloudAccount?.registerLocalWriter) return;
    cloudAccount.registerLocalWriter(mode => {
      if (mode === "export") return JSON.stringify({ ...profileRef.current,
        ...(localJournalRef.current ? { localEvidenceCheckpoint: localJournalRef.current.recoveryCheckpoint } : {}) });
      campaignWriteGateRef.current.suppress(); cameraPreferencesRef.current!.discard();
      cancelScheduledAutosave(); pendingAutosaveProfileRef.current = null;
      stateRef.current = { ...stateRef.current, paused: true }; setState(stateRef.current);
      ++localJournalGenerationRef.current;
      return localJournalOpeningRef.current?.then(journal => { journal.stop(); }, () => {});
    });
    return () => cloudAccount.registerLocalWriter?.(null);
  }, [cloud, cloudAccount?.runtime, cancelScheduledAutosave]);

  const flushScheduledAutosave = useCallback(() => {
    autosaveTaskRef.current = null;
    const pendingProfile = pendingAutosaveProfileRef.current;
    pendingAutosaveProfileRef.current = null;
    if (!pendingProfile) {
      return;
    }
    setProfile(pendingProfile);
    const result = attemptSaveProfile(pendingProfile);
    const saved = result.ok;
    if (!saved && !saveWarningShownRef.current) {
      saveWarningShownRef.current = true;
      publishSystemNotice(
        "alert.system.save-failed",
        describePrototypeStorageFailure(result.failure),
      );
    }
  }, [attemptSaveProfile, publishSystemNotice]);

  const scheduleActiveStateAutosave = useCallback(
    (nextState: GameState) => {
      pendingAutosaveProfileRef.current = stageActiveState(nextState);
      if (autosaveTaskRef.current === null) {
        autosaveTaskRef.current = requestPrototypeAutosaveTask(
          window,
          flushScheduledAutosave,
        );
      }
    },
    [flushScheduledAutosave, stageActiveState],
  );

  const execute = useCallback(
    (
      commandInput: GameCommandInput,
      options: ExecuteOptions = {},
    ): SessionActionResult<OperationReceipt["status"]> => {
      if (!cloud && campaignWriteGateRef.current.isSuppressed()) { if (commandInput.type !== "ADVANCE_TICK") showCommandProblem("This device session has been closed.", "rejection"); setAnnouncement("This device session has been closed."); return "rejected"; }
      if (localJournalRequired && (!localJournalRef.current || !localJournalRef.current.canAccept)) {
        if (commandInput.type !== "ADVANCE_TICK") showCommandProblem(localJournalRef.current ? "Device saving needs attention. Keep the app open and send a problem report." : "Preparing your device save. Try again in a moment.", localJournalRef.current ? "error" : "rejection"); return "rejected";
      }
      const operationId = `${sessionIdRef.current}.${++sequenceRef.current}`;
      const command = {
        ...commandInput,
        operationId,
      } as GameCommand;
      const previous = stateRef.current;
      if (cloud) {
        const publish = (next: GameState | null): OperationReceipt["status"] => {
        if (!next) {
          problemDiagnostics.event("command", "hosted-refused");
          if (command.type !== "ADVANCE_TICK") {
            setAnnouncement(showCloudActionRefusal(cloud, "Account saving must be checked before continuing."));
          }
          return "rejected";
        }
        if (stateRef.current !== next) { stateRef.current = next; setState(next); setProfile(stageActiveState(next)); }
        const receipt = next.operationReceipts[operationId];
        lastCommandReceiptRef.current = receipt;
        if (receipt && options.announceReceipt !== false) setAnnouncement(receipt.message);
        if (!receipt || receipt.status === "rejected") {
          problemDiagnostics.event("command", `rejected:${command.type}`);
          if (command.type !== "ADVANCE_TICK") showCommandProblem(receipt ? presentActionRejection(next, command, receipt.message) : "That action could not be completed. Try again.", receipt ? "rejection" : "error");
        } else if (command.type !== "ADVANCE_TICK") showCommandProblem(null);
        return receipt?.status ?? "rejected";
        };
        const dispatch = options.clockPulse && command.type === "ADVANCE_TICK"
          ? (input: GameCommand, context: typeof PROTOTYPE_DOMAIN_CONTEXT) => cloud.advanceClock(input as Extract<GameCommand, { type: "ADVANCE_TICK" }>, context)
          : cloud.executeControllerCommand.bind(cloud);
        const next = dispatch(command, { ...PROTOTYPE_DOMAIN_CONTEXT,
          guidanceBlockedTopicIds: guidanceContextRef.current.blockedTopicIds,
          guidanceAttentionBlocked: guidanceContextRef.current.attentionBlocked }, () => {
          usage?.activity();
          return usage?.createQuestionReceipt() ?? null;
        });
        return next instanceof Promise ? next.then(publish) : publish(next);
      }
      let next: GameState;
      try {
        const context = { ...PROTOTYPE_DOMAIN_CONTEXT, guidanceTipsDeliveryBlocked: !lastSaveSucceededRef.current,
          guidanceBlockedTopicIds: guidanceContextRef.current.blockedTopicIds, guidanceAttentionBlocked: guidanceContextRef.current.attentionBlocked };
        next = localJournalRef.current ? localJournalRef.current.execute(command, context) : gameReducer(previous, command, context);
      }
      catch (error) { problemDiagnostics.error("command", error); showCommandProblem("That action could not be completed. Try again or send a problem report."); return "rejected"; }
      if (next.facilityTick !== facilityHeartbeatRef.current.tick) facilityHeartbeatRef.current = { tick: next.facilityTick, at: Date.now() };
      try {
        if (usage && isFirstScoredAnswer(previous, next, command)) {
          usage.activity();
          const receipt = usage.createQuestionReceipt();
          if (receipt) profileRef.current = { ...profileRef.current, pendingUsageQuestions:
            boundUsageReceipts([...(profileRef.current.pendingUsageQuestions ?? []), receipt], Date.now()).receipts };
        }
      } catch (error) { problemDiagnostics.error("usage-receipt", error); }
      stateRef.current = next;
      setState(next);
      try { usage?.setGame({ campaignId: next.campaignId, paused: next.paused, finishReportOpen: finishReportOpenRef.current }); }
      catch (error) { problemDiagnostics.error("usage-state", error); }

      const shouldPersist = shouldPersistPrototypeCommand(
        command.type,
        next.facilityTick,
      );
      let saved = true;
      if (localJournalRef.current) {
        const staged = stageActiveState(next); setProfile(staged);
        localJournalRef.current.record(staged, command.type === "ADVANCE_TICK");
        lastSaveSucceededRef.current = false;
        const clock = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.clock, day = (clock.dayEndHour - clock.dayStartHour) * 60;
        if (Math.floor(previous.facilityTick / day) < Math.floor(next.facilityTick / day)) void localJournalRef.current.compact(true);
        else if (command.type === "SET_PAUSED" && command.paused) void localJournalRef.current.durable();
      } else if (command.type === "ADVANCE_TICK" && shouldPersist) {
        // Full localStorage serialization is deliberately deferred away from
        // the route-extension task so it cannot steal the next movement frame.
        scheduleActiveStateAutosave(next);
      } else if (shouldPersist && options.deferPersistence !== true) {
        saved = persistActiveState(next);
      } else {
        stageActiveState(next);
      }
      const receipt = next.operationReceipts[operationId];
      lastCommandReceiptRef.current = receipt;
      if (command.type !== "ADVANCE_TICK") showCommandProblem(receipt?.status === "rejected" ? presentActionRejection(next, command, receipt.message) : null, "rejection");
      const previousEventIds = new Set(
        previous.events.map((event) => event.id),
      );
      const newestEvent =
        options.announceEvents === true
          ? [...next.events]
              .reverse()
              .find(
                (event) =>
                  !previousEventIds.has(event.id) &&
                  !isPrototypeEventSuppressedFromPlayerFeed(
                    event.type,
                    event.definitionId,
                  ),
              )
          : undefined;

      if (options.announcementOverride) {
        setAnnouncement(options.announcementOverride);
      } else if (newestEvent) {
        setAnnouncement(newestEvent.message);
      } else if (options.announceReceipt !== false && receipt) {
        setAnnouncement(receipt.message);
      }

      if (
        shouldPersist &&
        !saved &&
        !saveWarningShownRef.current
      ) {
        saveWarningShownRef.current = true;
        publishSystemNotice(
          "alert.system.save-failed",
          lastSaveResultRef.current.ok
            ? "The browser rejected this save. Keep this tab open and try again."
            : describePrototypeStorageFailure(lastSaveResultRef.current.failure),
        );
      }

      return receipt?.status ?? "rejected";
    },
    [
      cloud,
      persistActiveState,
      publishSystemNotice,
      scheduleActiveStateAutosave,
      stageActiveState,
      usage,
    ],
  );

  useEffect(
    () => () => {
      if (cloud) return;
      if (localJournalRequired) return; // The journal lifetime cleanup drains small accepted rows.
      const pendingProfile = pendingAutosaveProfileRef.current;
      cancelScheduledAutosave();
      pendingAutosaveProfileRef.current = null;
      if (accountId !== null || pendingProfile) {
        // Sign-out/account switch also flushes ticks staged since the last
        // checkpoint, using this session's captured account namespace.
        attemptSaveProfile(accountId === null ? pendingProfile! : profileRef.current);
      }
    },
    [attemptSaveProfile, cancelScheduledAutosave, cloud],
  );

  const executeBuildCommand = useCallback(
    actions.action(function* (commandInput: GameCommandInput) {
      const before = stateRef.current;
      const status = mobileHallwayBatchRef.current
        ? (yield execute(commandInput, { deferPersistence: true }))
        : (yield execute(commandInput));
      if (mobileHallwayBatchRef.current) return status;
      if (status === "applied") {
        buildHistoryRef.current = [
          ...buildHistoryRef.current,
          before,
        ];
        const undoLabel = describeBuildUndoAction(
          before,
          stateRef.current,
          commandInput,
          (roomDefinitionId) =>
            getRoomDefinition(roomDefinitionId)?.displayName ??
            roomDefinitionId,
        );
        buildHistoryLabelsRef.current = [
          ...buildHistoryLabelsRef.current,
          undoLabel,
        ];
        if (mobileBuildHistoryLimitRef.current) trimMobileBuildHistory(buildHistoryRef.current, buildHistoryLabelsRef.current);
        setBuildUndoCount(buildHistoryRef.current.length);
        setBuildUndoLabel(undoLabel);
        setBuildExitBlockedReason(null);
        setBuildExitBlockedIssues([]);
        // A hallway drag is many tiny commands; never scan the facility for
        // warnings on every painted tile. Room/door confirmations are bounded
        // user actions, independent of ordinary ticks or save preparation.
        const warning = commandInput.type === "PLACE_ROOM" && commandInput.roomDefinitionId !== "room.hallway" || commandInput.type === "MOVE_ROOM"
          ? getRoomAccessWarning(stateRef.current, commandInput.roomId)
          : commandInput.type === "PLACE_DOOR" || commandInput.type === "REMOVE_DOOR"
            ? getBuildAccessWarning(stateRef.current, "roomId" in commandInput ? commandInput.roomId : undefined) : null;
        if (warning) showCommandProblem(warning, "warning");
      }
      return status;
    }),
    [execute],
  );

  const blueprint = useRemodelBlueprint({
    state, buildMode, getState: () => stateRef.current,
    edit: (id, step) => {
      const room = stateRef.current.rooms.find(row => row.id === id);
      if (!room) return;
      setSelectedRoomInstanceId(id); setMovingRoomInstanceId(id);
      setSelectedRoomDefinitionId(room.roomDefinitionId); setPlacementOrientation(step.orientation);
    },
    clearPlacement: () => { setSelectedRoomDefinitionId(null); setMovingRoomInstanceId(null); setPlacementOrientation(0); },
    commit: rooms => executeBuildCommand({ type: "APPLY_REMODEL_PLAN", rooms }),
    announce: setAnnouncement,
  });

  const undoBuildAction = useCallback(actions.action(function* () {
    if (!buildMode || buildHistoryRef.current.length === 0) {
      showCommandProblem("There is no build action to undo.", "rejection"); setAnnouncement("There is no build action to undo.");
      return;
    }
    const previous = buildHistoryRef.current.at(-1)!;
    if (cloud && !(yield cloud.undoBuildAsync(previous))) {
      setAnnouncement(showCloudActionRefusal(cloud, "Check the account save before undoing this build action."));
      return;
    }
    if (localJournalRef.current) {
      if (!localJournalRef.current.canAccept) { showCommandProblem("Device saving needs attention before undoing."); return; }
      localJournalRef.current.undo(previous);
    }
    buildHistoryRef.current = buildHistoryRef.current.slice(0, -1);
    buildHistoryLabelsRef.current = buildHistoryLabelsRef.current.slice(0, -1);
    setBuildUndoLabel(buildHistoryLabelsRef.current.at(-1) ?? null);
    const restored = cloud?.state ?? previous;
    stateRef.current = restored;
    setState(restored);
    if (!cloud) persistActiveState(previous);
    setBuildUndoCount(buildHistoryRef.current.length);
    setBuildExitBlockedReason(null);
    setBuildExitBlockedIssues([]);
    if (selectedRoomDefinitionId !== "room.hallway") {
      setSelectedRoomDefinitionId(null);
    }
    setMovingRoomInstanceId(null);
    setAnnouncement("The last build action was undone.");
  }), [buildMode, cloud, persistActiveState, selectedRoomDefinitionId]);

  useEffect(() => {
    if (!buildMode) {
      return;
    }
    const validation = getFacilityAccessValidation(state);
    const nextReason = validation.valid
      ? null
      : validation.reason ??
        "Every required room needs a valid reachable door.";
    setBuildExitBlockedReason((current) =>
      current === nextReason ? current : nextReason,
    );
    setBuildExitBlockedIssues((current) => {
      const next = validation.issues;
      return current.length === next.length &&
        current.every((issue, index) => issue === next[index])
        ? current
        : next;
    });
  }, [buildMode, state]);

  useEffect(() => {
    if (cloud || localJournalRequired) return;
    const result = attemptSaveProfile(profileRef.current);
    if (!result.ok) {
      saveWarningShownRef.current = true;
      publishSystemNotice(
        "alert.system.save-failed",
        describePrototypeStorageFailure(result.failure),
      );
    }
  }, [attemptSaveProfile, cloud, publishSystemNotice]);

  useEffect(() => {
    const handleVisibilityChange = (event?: Event) => {
      const visible = document.visibilityState === "visible";
      setDocumentVisible(visible);
      if (cloud && visible && event && !cloudPresentationCoveredRef.current) void cloud.foreground();
      if (cloud && !visible) {
        cloud.coordinator.markBackground();
        if (cloudPresentationCoveredRef.current) void cloud.durable(); else void cloud.checkpointNow("hidden");
        return;
      }
      if (!visible && !stateRef.current.paused) {
        execute(
          {
            type: "SET_PAUSED",
            paused: true,
          },
          {
            announcementOverride:
              "Facility paused because this tab is no longer visible. Select Resume when you return.",
          },
        );
        publishSystemNotice(
          "alert.system.hidden-pause",
          "Game paused while the page was hidden. Resume when ready.",
        );
      }
      if (!visible && localJournalRef.current) void localJournalRef.current.durable();
    };

    const handlePageHide = () => {
      if (cloud) {
        cloud.coordinator.markBackground();
        if (cloudPresentationCoveredRef.current) void cloud.durable(); else void cloud.checkpointNow("pagehide");
        return;
      }
      if (localJournalRef.current) { void localJournalRef.current.durable(); return; }
      // Idle autosaves optimize live animation, but a refresh or navigation
      // must still synchronously commit the latest staged tick before the old
      // document is discarded.
      cancelScheduledAutosave();
      pendingAutosaveProfileRef.current = null;
      attemptSaveProfile(profileRef.current);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("freeze", handlePageHide);
    handleVisibilityChange();
    return () => {
      document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange,
      );
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("freeze", handlePageHide);
    };
  }, [attemptSaveProfile, cancelScheduledAutosave, cloud, execute, publishSystemNotice]);

  const campaignGuidance = getCampaignTutorialGuidance(profile, { campaignId: state.campaignId, state });
  const tutorialsEnabled = campaignGuidance.mode === "guided";
  const tutorialTickIntervalMs = getTutorialTickIntervalMs(state, tutorialsEnabled);

  useEffect(() => {
    // The watchdog must survive a stale React visibility flag. iOS can return
    // without visibility/focus events; use the document and current refs inside
    // this lightweight observer even while no primary tick interval is active.
    return startFacilityClock(window, tutorialTickIntervalMs,
      () => ({ tick: stateRef.current.facilityTick, paused: stateRef.current.paused || finishReportOpenRef.current,
        speed: stateRef.current.simulationSpeed, visible: document.visibilityState !== "hidden", allowed: !cloud || cloud.canExecute }),
      () => actions.tick(() => execute({ type: "ADVANCE_TICK", advancedAtRealMs: Date.now() }, { clockPulse: true, announceReceipt: false, announceEvents: true })));
  }, [cloud, documentVisible, execute, state.paused, finishReportOpen, tutorialTickIntervalMs]);

  const exitManagementMode = useCallback(actions.action(function* () {
    if (!managementMode) {
      return;
    }
    setManagementMode(false);
    if (!preManagementPausedRef.current && stateRef.current.paused) {
      (yield execute(
        { type: "SET_PAUSED", paused: false },
        { announceReceipt: false },
      ));
    }
    setAnnouncement(
      preManagementPausedRef.current
        ? "Management Mode closed. The clinic remains paused."
        : "Management Mode closed. Facility operations resumed.",
    );
  }), [cloud, execute, managementMode]);

  const enterManagementMode = useCallback(actions.action(function* () {
    if (cloud && !cloud.canExecuteAction) { showCommandProblem("Check the account save before entering Management Mode.", "rejection"); setAnnouncement("Check the account save before entering Management Mode."); return; }
    if (managementMode || buildMode) {
      return;
    }
    const current = stateRef.current;
    preManagementPausedRef.current = current.paused;
    if (current.openEmployeeDiscussionId) {
      (yield execute({ type: "CLOSE_EMPLOYEE_DISCUSSION", discussionId: current.openEmployeeDiscussionId }, { announceReceipt: false }));
    }
    if (current.openChartEncounterId !== null) {
      (yield execute(
        {
          type: "CLOSE_CHART",
          encounterId: current.openChartEncounterId,
        },
        { announceReceipt: false },
      ));
      setSummaryVisible(false);
    }
    if (!stateRef.current.paused) {
      (yield execute(
        { type: "SET_PAUSED", paused: true },
        { announceReceipt: false },
      ));
    }
    setManagementMode(true);
    (yield execute({type: "RECORD_GUIDANCE_TOPIC_EXPOSURE", topicIds: ["management"]}, {announceReceipt: false}));
    setAnnouncement(
      "Management Mode opened. Facility time is paused while you manage staff.",
    );
  }), [buildMode, cloud, execute, managementMode]);

  const closeEmployeeDiscussion = useCallback(actions.action(function* () {
    const discussionId = stateRef.current.openEmployeeDiscussionId;
    if (discussionId) (yield execute({type: "CLOSE_EMPLOYEE_DISCUSSION", discussionId}));
  }), [execute]);
  const openEmployeeDiscussion = useCallback(actions.action(function* (discussionId: string) {
    if (managementMode) (yield* exitManagementMode.steps());
    const current = stateRef.current;
    if (current.openChartEncounterId) {
      const acknowledgment = getChartFeedbackAcknowledgmentCommand(current, current.openChartEncounterId);
      if (acknowledgment && (yield execute(acknowledgment)) !== "applied") return;
      if (stateRef.current.openChartEncounterId === current.openChartEncounterId &&
          (yield execute({type: "CLOSE_CHART", encounterId: current.openChartEncounterId})) !== "applied") return;
      setSummaryVisible(false);
    }
    if (current.openEmployeeDiscussionId && current.openEmployeeDiscussionId !== discussionId) {
      (yield execute({type: "CLOSE_EMPLOYEE_DISCUSSION", discussionId: current.openEmployeeDiscussionId}));
    }
    (yield execute({type: "OPEN_EMPLOYEE_DISCUSSION", discussionId}));
  }), [execute, exitManagementMode, managementMode]);
  const answerEmployeeDiscussion = useCallback(actions.action(function* (answerChoiceId: string) {
    const current = stateRef.current;
    const discussion = current.openEmployeeDiscussionId ? current.employeeDiscussions?.[current.openEmployeeDiscussionId] : undefined;
    const node = discussion?.frozenCase.decisionNodes[discussion.currentNodeIndex];
    if (!discussion || !node) { showCommandProblem("Open the team discussion again before answering.", "rejection"); return; }
    (yield execute({type: "SUBMIT_EMPLOYEE_DISCUSSION_ANSWER", discussionId: discussion.id, decisionNodeId: node.id, answerChoiceId, reviewedAtMs: Date.now()}));
  }), [execute]);
  const acknowledgeEmployeeDiscussion = useCallback(actions.action(function* () {
    const current = stateRef.current;
    const discussion = current.openEmployeeDiscussionId ? current.employeeDiscussions?.[current.openEmployeeDiscussionId] : undefined;
    const node = discussion?.frozenCase.decisionNodes[discussion.currentNodeIndex];
    if (!discussion || !node) { showCommandProblem("Open the team discussion again to continue.", "rejection"); return; }
    if ((yield execute({type: "ACKNOWLEDGE_EMPLOYEE_DISCUSSION_FEEDBACK", discussionId: discussion.id, decisionNodeId: node.id})) !== "applied") return;
    // The feedback card already holds the teaching text, so the final
    // acknowledgment files the discussion instead of opening a summary page.
    if (stateRef.current.employeeDiscussions?.[discussion.id]?.lifecycle === "resolved_summary_available") {
      (yield execute({type: "FILE_EMPLOYEE_DISCUSSION", discussionId: discussion.id}));
    }
  }), [execute]);
  const fileEmployeeDiscussion = useCallback(actions.action(function* () {
    const discussionId = stateRef.current.openEmployeeDiscussionId;
    if (discussionId) (yield execute({type: "FILE_EMPLOYEE_DISCUSSION", discussionId}));
  }), [execute]);

  const openPatient = useCallback(
    actions.action(function* (encounterId: string) {
      if (managementMode) {
        (yield* exitManagementMode.steps());
      }
      if (stateRef.current.openEmployeeDiscussionId) {
        (yield execute({type: "CLOSE_EMPLOYEE_DISCUSSION", discussionId: stateRef.current.openEmployeeDiscussionId}));
      }
      const currentlyOpen = stateRef.current.openChartEncounterId;
      if (currentlyOpen !== null && currentlyOpen !== encounterId) {
        const acknowledgment = getChartFeedbackAcknowledgmentCommand(stateRef.current, currentlyOpen);
        if (acknowledgment && (yield execute(acknowledgment)) !== "applied") return;
        if (stateRef.current.openChartEncounterId === currentlyOpen &&
            (yield execute({ type: "CLOSE_CHART", encounterId: currentlyOpen })) !== "applied") return;
      }
      const status = (yield execute({
        type: "OPEN_CHART",
        encounterId,
      }));
      if (status === "applied") {
        setSummaryVisible(false);
      }
    }),
    [execute, exitManagementMode, managementMode],
  );

  const closeChart = useCallback(actions.action(function* () {
    const encounterId = stateRef.current.openChartEncounterId;
    if (encounterId === null) {
      return;
    }
    const acknowledgment = getChartFeedbackAcknowledgmentCommand(
      stateRef.current,
      encounterId,
    );
    if (acknowledgment && (yield execute(acknowledgment)) !== "applied") {
      return;
    }
    // A pending service route closes its chart while feedback is acknowledged.
    // Re-read state so this close path never issues a second close command.
    if (stateRef.current.openChartEncounterId !== encounterId) {
      setSummaryVisible(false);
      return;
    }
    const status = (yield execute({
      type: "CLOSE_CHART",
      encounterId,
    }));
    if (status === "applied") {
      setSummaryVisible(false);
    }
  }), [execute]);

  const fileChart = useCallback(actions.action(function* () {
    (yield* closeChart.steps());
  }), [closeChart]);

  const submitAnswer = useCallback(
    actions.action(function* (choiceId: string) {
      const currentState = stateRef.current;
      const encounterId = currentState.openChartEncounterId;
      if (encounterId === null) {
        showCommandProblem("Open an action-ready chart before answering.", "rejection"); setAnnouncement("Open an action-ready chart before answering.");
        return;
      }
      const question = getCurrentQuestion(currentState, encounterId);
      if (!question) {
        showCommandProblem("This chart does not currently have a question.", "rejection"); setAnnouncement("This chart does not currently have a question.");
        return;
      }
      (yield execute({
        type: "SUBMIT_ANSWER",
        encounterId,
        decisionNodeId: question.node.id,
        answerChoiceId: choiceId,
        reviewedAtMs: Date.now(),
      }));
    }),
    [execute],
  );

  const flagQuestionForReview = useCallback<SubmitQuestionReviewFlag>(
    (decisionNodeId, comment = "", captured) => {
      const currentState = stateRef.current;
      const subjectId = currentState.openEmployeeDiscussionId ?? currentState.openChartEncounterId;
      const input = captured ?? (subjectId ? questionReviewContext(currentState, subjectId, decisionNodeId) : null);
      if (!input || input.decisionNodeId !== decisionNodeId) {
        setAnnouncement("This question could not be identified, so no review flag was stored.");
        return;
      }
      const activeCampaign = profileRef.current.campaigns.find((campaign) => campaign.campaignId === input.campaignId);
      const result = recordQuestionReviewFlag(questionReviewFlagsRef.current, {
        ...input, clinicName: activeCampaign?.name ?? input.clinicName, comment: comment.slice(0, 500),
      }, Date.now());
      questionReviewFlagsRef.current = result.flags;
      setQuestionReviewFlags(result.flags);
      // A pending campaign candidate has priority over auxiliary history.
      void (cloud ? cloud.durable() : Promise.resolve(true)).then(durable => {
        if (!durable || !reviewFlagsLiveRef.current || accountId && usage && !usage.canRecordQuestions()) return false;
        return saveQuestionReviewFlagsDurably(result.flags, undefined, accountId);
      }).then(persisted => {
        if (reviewFlagsLiveRef.current && questionReviewFlagsRef.current === result.flags)
          setAnnouncement(persisted ? "Question flagged for developer review." : "Question flagged for this session, but browser storage was unavailable.");
      });
    },
    [accountId, cloud, usage],
  );

  const setQuestionReviewStatus = useCallback(
    (flagId: string, status: QuestionReviewFlagStatus) => {
      const next = setQuestionReviewFlagStatus(
        questionReviewFlagsRef.current,
        flagId,
        status,
      );
      questionReviewFlagsRef.current = next;
      setQuestionReviewFlags(next);
      void saveQuestionReviewFlagsDurably(next, undefined, accountId).then(persisted => {
        if (!reviewFlagsLiveRef.current || questionReviewFlagsRef.current !== next) return;
        setAnnouncement(
          persisted
            ? status === "reviewed"
              ? "Question review marked complete."
              : "Question returned to the developer review queue."
            : "Question review status changed for this session only.",
        );
      });
    },
    [],
  );

  const acknowledgeTerminalFeedback = useCallback(actions.action(function* () {
    const encounterId = stateRef.current.openChartEncounterId;
    if (encounterId === null) {
      return;
    }
    const acknowledgment = getChartFeedbackAcknowledgmentCommand(
      stateRef.current,
      encounterId,
    );
    if (acknowledgment) {
      (yield execute(acknowledgment));
    }
  }), [execute]);

  const toggleSummary = useCallback(() => {
    setSummaryVisible((currentlyVisible) => {
      const nextVisible = !currentlyVisible;
      setAnnouncement(
        nextVisible ? "Learning summary opened." : "Learning summary hidden.",
      );
      return nextVisible;
    });
  }, []);

  const beginPlacement = useCallback((roomDefinitionId: string) => {
    if (blueprint.view.active) { setAnnouncement("Apply or cancel the blueprint before starting construction."); return; }
    if (!buildMode) {
      showCommandProblem("Enter Build Mode before selecting construction.", "rejection"); setAnnouncement("Enter Build Mode before selecting construction.");
      return;
    }
    setSelectedRoomDefinitionId(roomDefinitionId);
    setMovingRoomInstanceId(null);
    setSelectedRoomInstanceId(null);
    setPlacementOrientation(0);
    setAnnouncement(
      roomDefinitionId === "room.hallway"
        ? "Hallway tool active. Click individual squares or drag across the map; select Build Hallway again when finished."
        : "Placement tool ready. Choose a clear area; add its doors separately.",
    );
  }, [buildMode, blueprint.view.active]);

  const cancelPlacement = useCallback(() => {
    setSelectedRoomDefinitionId(null);
    setMovingRoomInstanceId(null);
    setPlacementOrientation(0);
    setAnnouncement("Room placement canceled.");
  }, []);

  const rotatePlacement = useCallback(() => {
    if (!selectedRoomDefinitionId) {
      showCommandProblem("Select a room before rotating it.", "rejection"); setAnnouncement("Select a room before rotating it.");
      return;
    }
    const reason = movingRoomInstanceId && roomRemodelSelectionReason(stateRef.current, movingRoomInstanceId);
    if (reason) { showCommandProblem(reason, "rejection"); setAnnouncement(reason); return; }
    const orientations = getApprovedPlacementOrientations(
      selectedRoomDefinitionId,
    );
    if (orientations.length <= 1) {
      showCommandProblem("This room has a fixed furniture orientation.", "rejection"); setAnnouncement("This room has a fixed furniture orientation.");
      return;
    }
    setPlacementOrientation((current) => {
      const currentIndex = orientations.indexOf(current);
      return orientations[
        (currentIndex + 1 + orientations.length) % orientations.length
      ]!;
    });
    setAnnouncement("Placement rotated 90 degrees.");
  }, [selectedRoomDefinitionId, movingRoomInstanceId]);

  const placeRoom = useCallback(
    actions.action(function* (tileX: number, tileY: number, requestedOrientation?: RoomOrientation) {
      if (!buildMode) { showCommandProblem("Enter Build Mode before moving or placing a room.", "rejection"); setAnnouncement("Enter Build Mode before moving or placing a room."); return false; }
      const roomDefinitionId = selectedRoomDefinitionId;
      if (!roomDefinitionId) {
        showCommandProblem("Select a room before choosing its location.", "rejection"); setAnnouncement("Select a room before choosing its location.");
        return false;
      }
      const reason = movingRoomInstanceId && roomRemodelSelectionReason(stateRef.current, movingRoomInstanceId);
      if (reason) { showCommandProblem(reason, "rejection"); setAnnouncement(reason); return false; }
      if (movingRoomInstanceId && blueprint.view.active) {
        return blueprint.stage({ roomId: movingRoomInstanceId, x: tileX, y: tileY, orientation: requestedOrientation ?? placementOrientation });
      }
      if (movingRoomInstanceId) {
        const moving = stateRef.current.rooms.find(room => room.id === movingRoomInstanceId);
        if (!moving || !getRoomDefinition(moving.roomDefinitionId)) {
          showCommandProblem("That room is no longer available.", "rejection"); setAnnouncement("That room is no longer available."); return false;
        }
        const orientation = requestedOrientation ?? placementOrientation;
        const status = (yield* executeBuildCommand.steps(orientation === moving.orientation ? {
          type: "MOVE_ROOM", roomId: movingRoomInstanceId, x: tileX, y: tileY,
        } : { type: "APPLY_REMODEL_PLAN", rooms: [{ roomId: movingRoomInstanceId, x: tileX, y: tileY, orientation }] }));
        if (status === "applied") {
          setSelectedRoomDefinitionId(null);
          setMovingRoomInstanceId(null);
          setSelectedRoomInstanceId(movingRoomInstanceId);
        }
        return status === "applied";
      }
      const roomId = nextInstanceId(
        "room.instance",
        stateRef.current.rooms.map((room) => room.id),
      );
      const status = (yield* executeBuildCommand.steps({
        type: "PLACE_ROOM",
        roomId,
        roomDefinitionId,
        x: tileX,
        y: tileY,
        orientation: getApprovedPlacementOrientations(roomDefinitionId).includes(
          requestedOrientation ?? placementOrientation,
        )
          ? (requestedOrientation ?? placementOrientation)
          : 0,
      }));
      if (status === "applied") {
        if (roomDefinitionId === "room.hallway") {
          // Hallways are a persistent paint tool. Keep it active across each
          // successful square until the player toggles it off explicitly.
          setSelectedRoomInstanceId(null);
          setAnnouncement(
            "Hallway placed. Continue clicking or drag across the map; select Build Hallway again when finished.",
          );
        } else {
          setSelectedRoomDefinitionId(null);
          setSelectedRoomInstanceId(roomId);
          setPlacementOrientation(0);
          setAnnouncement(
            "Room placed and selected. Add a valid zero-cost door before returning to play.",
          );
        }
      }
      return status === "applied";
    }),
    [
      executeBuildCommand,
      blueprint.view.active, blueprint.stage, buildMode,
      movingRoomInstanceId,
      placementOrientation,
      selectedRoomDefinitionId,
    ],
  );

  // This method is exposed only to MobileShell. The desktop placeRoom path above
  // still executes, saves and snapshots every cell separately.
  const commitMobileHallway = useCallback(actions.action(function* (cells: readonly GridPoint[]) {
    if (!buildMode || selectedRoomDefinitionId !== "room.hallway" || movingRoomInstanceId || mobileHallwayBatchRef.current) return false;
    const before = stateRef.current;
    const preview = previewMobileHallway(before, cells);
    if (preview.buildCells.length === 0) return false;
    let applied = 0;
    mobileHallwayBatchRef.current = true;
    try {
      for (const cell of preview.buildCells) {
        if (!(yield* placeRoom.steps(cell.x, cell.y, 0))) break;
        applied += 1;
      }
    } finally {
      mobileHallwayBatchRef.current = false;
      if (applied > 0) {
        const label = describeBuildUndoAction(before, stateRef.current,
          { type: "PLACE_ROOM", roomDefinitionId: "room.hallway" },
          id => getRoomDefinition(id)?.displayName ?? id);
        buildHistoryRef.current = [...buildHistoryRef.current, before];
        buildHistoryLabelsRef.current = [...buildHistoryLabelsRef.current, label];
        if (mobileBuildHistoryLimitRef.current) trimMobileBuildHistory(buildHistoryRef.current, buildHistoryLabelsRef.current);
        setBuildUndoCount(buildHistoryRef.current.length);
        setBuildUndoLabel(label);
        setBuildExitBlockedReason(null);
        setBuildExitBlockedIssues([]);
        setAnnouncement(`Built ${applied} hallway cell${applied === 1 ? "" : "s"}. Undo reverses this stroke.`);
        const saved = cloud ? true : persistActiveState(stateRef.current);
        if (!saved && !saveWarningShownRef.current) {
          saveWarningShownRef.current = true;
          publishSystemNotice("alert.system.save-failed", lastSaveResultRef.current.ok
            ? "The browser rejected this save. Keep this tab open and try again."
            : describePrototypeStorageFailure(lastSaveResultRef.current.failure));
        }
      }
    }
    return applied > 0;
  }), [buildMode, cloud, selectedRoomDefinitionId, movingRoomInstanceId, placeRoom, persistActiveState, publishSystemNotice]);

  const previewMobileRoom = useCallback((x: number, y: number, orientation?: RoomOrientation) => {
    if (blueprint.view.active && movingRoomInstanceId) {
      const reason = roomRemodelSelectionReason(stateRef.current, movingRoomInstanceId);
      if (reason) return { valid: false, reason, cost: 0 };
      const room = stateRef.current.rooms.find(row => row.id === movingRoomInstanceId);
      const definition = room && getRoomDefinition(room.roomDefinitionId);
      if (!room || !definition) return { valid: false, reason: "That room is no longer available.", cost: 0 };
      const size = getRotatedFootprint(definition, orientation ?? placementOrientation);
      const facility = PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.facility;
      const valid = Number.isSafeInteger(x) && Number.isSafeInteger(y) && x >= 0 && y >= 0 && x + size.width <= facility.gridWidth && y + size.height <= facility.gridHeight;
      return { valid, reason: valid ? null : "The room does not fit inside the facility.", cost: 0 };
    }
    return previewMobilePlacement(stateRef.current, selectedRoomDefinitionId, movingRoomInstanceId, x, y, orientation ?? placementOrientation);
  }, [selectedRoomDefinitionId, movingRoomInstanceId, placementOrientation, blueprint.view.active]);
  const previewMobileHallwayCells = useCallback((cells: readonly GridPoint[]) => previewMobileHallway(stateRef.current, cells), []);
  const previewMobileDoorRequest = useCallback<MobileBuildActions["previewDoor"]>(request => previewMobileDoor(stateRef.current, request), []);

  const enterBuildMode = useCallback(actions.action(function* () {
    if (cloud && !cloud.canExecuteAction) { showCommandProblem("Check the account save before entering Build Mode.", "rejection"); setAnnouncement("Check the account save before entering Build Mode."); return; }
    if (buildMode) {
      return;
    }
    if (managementMode) {
      (yield* exitManagementMode.steps());
    }
    const current = stateRef.current;
    preBuildPausedRef.current = current.paused;
    buildHistoryRef.current = [];
    buildHistoryLabelsRef.current = [];
    setBuildUndoCount(0);
    setBuildUndoLabel(null);
    setBuildExitBlockedReason(null);
    setBuildExitBlockedIssues([]);
    setBuildExitBlockedIssues([]);
    if (current.openEmployeeDiscussionId) {
      (yield execute({ type: "CLOSE_EMPLOYEE_DISCUSSION", discussionId: current.openEmployeeDiscussionId }, { announceReceipt: false }));
    }
    if (current.openChartEncounterId !== null) {
      (yield execute(
        {
          type: "CLOSE_CHART",
          encounterId: current.openChartEncounterId,
        },
        { announceReceipt: false },
      ));
      setSummaryVisible(false);
    }
    if (!stateRef.current.paused) {
      (yield execute(
        { type: "SET_PAUSED", paused: true },
        { announceReceipt: false },
      ));
    }
    setBuildMode(true);
    setSelectedRoomDefinitionId(null);
    setMovingRoomInstanceId(null);
    setSelectedRoomInstanceId(null);
    setPlacementOrientation(0);
    setAnnouncement(
      "Build Mode opened. Facility time is paused while you remodel.",
    );
  }), [buildMode, cloud, execute, exitManagementMode, managementMode]);

  const exitBuildMode = useCallback(actions.action(function* () {
    if (!buildMode) {
      return;
    }
    if (blueprint.view.active && blueprint.view.steps.length) {
      setAnnouncement("Apply or cancel the blueprint before returning to play.");
      showCommandProblem("Apply or cancel the blueprint before returning to play.", "rejection"); return;
    }
    const validation = getBuildExitAccessValidation(stateRef.current);
    if (!validation.valid) {
      const reason =
        validation.reason ??
        "Every required room needs a valid reachable door.";
      setBuildExitBlockedReason(reason);
      setBuildExitBlockedIssues(validation.issues);
      setAnnouncement(`Cannot return to play: ${reason}`);
      return;
    }
    if (!preBuildPausedRef.current && stateRef.current.paused && (yield execute(
      { type: "SET_PAUSED", paused: false },
      { announceReceipt: false },
    )) !== "applied") return;
    setBuildMode(false);
    buildHistoryRef.current = [];
    buildHistoryLabelsRef.current = [];
    setBuildUndoCount(0);
    setBuildUndoLabel(null);
    setBuildExitBlockedReason(null);
    setBuildExitBlockedIssues([]);
    setSelectedRoomDefinitionId(null);
    setMovingRoomInstanceId(null);
    setSelectedRoomInstanceId(null);
    setPlacementOrientation(0);
    setAnnouncement(
      preBuildPausedRef.current
        ? "Build Mode closed. The clinic remains paused."
        : "Build Mode closed. Facility operations resumed.",
    );
  }), [buildMode, cloud, execute, blueprint.view.active, blueprint.view.steps.length]);

  const selectRoom = useCallback((roomInstanceId: string) => {
    setSelectedRoomInstanceId(roomInstanceId);
    setSelectedRoomDefinitionId(null);
    setMovingRoomInstanceId(null);
    setAnnouncement("Room selected. Upgrade or sell it from Build Mode.");
  }, []);

  const sellSelectedRoom = useCallback(actions.action(function* (roomId: string, saleConfirmationToken?: string) {
    if (!roomId) {
      showCommandProblem("Select a room to sell.", "rejection"); setAnnouncement("Select a room to sell.");
      return;
    }
    const status = (yield* executeBuildCommand.steps({
      type: "SELL_ROOM",
      roomId,
      saleConfirmationToken,
    }));
    if (status === "applied" && selectedRoomInstanceId === roomId) {
      setSelectedRoomInstanceId(null);
    }
  }), [executeBuildCommand, selectedRoomInstanceId]);

  const upgradeSelectedRoom = useCallback(actions.action(function* () {
    if (!selectedRoomInstanceId) {
      showCommandProblem("Select a room to upgrade.", "rejection"); setAnnouncement("Select a room to upgrade.");
      return;
    }
    (yield* executeBuildCommand.steps({
      type: "UPGRADE_ROOM",
      roomId: selectedRoomInstanceId,
    }));
  }), [executeBuildCommand, selectedRoomInstanceId]);

  const upgradeRoom = useCallback(actions.action(function* (roomId: string) {
    if (!buildMode) {
      showCommandProblem("Enter Build Mode before upgrading a room.", "rejection"); setAnnouncement("Enter Build Mode before upgrading a room.");
      return;
    }
    (yield* executeBuildCommand.steps({ type: "UPGRADE_ROOM", roomId }));
  }), [buildMode, executeBuildCommand]);

  const beginMoveSelectedRoom = useCallback(() => {
    if (!buildMode) { showCommandProblem("Enter Build Mode before moving a room.", "rejection"); setAnnouncement("Enter Build Mode before moving a room."); return; }
    if (!selectedRoomInstanceId) {
      showCommandProblem("Select a room to move.", "rejection"); setAnnouncement("Select a room to move.");
      return;
    }
    const reason = roomRemodelSelectionReason(stateRef.current, selectedRoomInstanceId);
    if (reason) { showCommandProblem(reason, "rejection"); setAnnouncement(reason); return; }
    const room = stateRef.current.rooms.find(
      (candidate) => candidate.id === selectedRoomInstanceId,
    );
    if (!room || !getRoomDefinition(room.roomDefinitionId)) {
      showCommandProblem("That room is no longer available.", "rejection"); setAnnouncement("That room is no longer available.");
      return;
    }
    if (blueprint.view.active) { blueprint.view.editRoom(room.id); return; }
    setMovingRoomInstanceId(room.id);
    setSelectedRoomDefinitionId(room.roomDefinitionId);
    setPlacementOrientation(room.orientation);
    setAnnouncement(
      "Move tool ready. Choose a clear destination for the room.",
    );
  }, [selectedRoomInstanceId, buildMode, blueprint.view.active, blueprint.view.editRoom]);

  const placeDoor = useCallback(
    actions.action(function* (roomId: string, side: CardinalDirection, offset: number) {
      if (!buildMode) {
        showCommandProblem("Enter Build Mode before placing a door.", "rejection"); setAnnouncement("Enter Build Mode before placing a door.");
        return;
      }
      const status = (yield* executeBuildCommand.steps({
        type: "PLACE_DOOR",
        doorId: nextInstanceId(
          "door.instance",
          stateRef.current.doors.map((door) => door.id),
        ),
        roomId,
        side,
        offset,
      }));
      if (status === "applied") {
        setSelectedRoomDefinitionId(null);
        setMovingRoomInstanceId(null);
        setSelectedRoomInstanceId(roomId);
      }
    }),
    [buildMode, executeBuildCommand],
  );

  const removeDoor = useCallback(
    actions.action(function* (doorId: string) {
      (yield* executeBuildCommand.steps({
        type: "REMOVE_DOOR",
        doorId,
      }));
    }),
    [executeBuildCommand],
  );

  const hireStaff = useCallback(
    actions.action(function* (staffRoleDefinitionId: string) {
      (yield execute({
        type: "HIRE_STAFF",
        employeeId: nextInstanceId(
          "employee.instance",
          stateRef.current.employees.map((employee) => employee.id),
        ),
        staffRoleDefinitionId,
      }));
    }),
    [execute],
  );

  const trainEmployee = useCallback(
    actions.action(function* (employeeId: string) {
      (yield execute({ type: "TRAIN_EMPLOYEE", employeeId }));
    }),
    [execute],
  );

  const changeEmployeeSalary = useCallback(
    actions.action(function* (employeeId: string, direction: -1 | 1, catchUpSalary?: number) {
      const current = stateRef.current;
      const employee = current.employees.find(
        (candidate) => candidate.id === employeeId,
      );
      const role = employee
        ? getStaffRoleDefinition(employee.staffRoleDefinitionId)
        : null;
      if (!employee || !role) {
        setAnnouncement("That employee is no longer available.");
        return;
      }
      if (catchUpSalary !== undefined && !canApplyStaffCatchUp(current, employee, catchUpSalary)) {
        setAnnouncement("The catch-up offer changed. Check the employee’s current pay and the next payroll.");
        return;
      }
      const requested =
        employee.salaryPerExpenseInterval +
        direction * role.salaryAdjustmentStep;
      const salary = catchUpSalary ?? Math.max(
        role.minimumSalaryPerExpenseInterval,
        Math.min(role.maximumSalaryPerExpenseInterval, requested),
      );
      (yield execute({
        type: "SET_EMPLOYEE_SALARY",
        employeeId,
        salaryPerExpenseInterval: salary,
      }));
    }),
    [execute],
  );

  const decreaseEmployeeSalary = useCallback(
    actions.action(function* (employeeId: string) { return (yield* changeEmployeeSalary.steps(employeeId, -1)); }),
    [changeEmployeeSalary],
  );
  const increaseEmployeeSalary = useCallback(
    actions.action(function* (employeeId: string, catchUpSalary?: number) {
      return (yield* changeEmployeeSalary.steps(employeeId, 1, catchUpSalary));
    }),
    [changeEmployeeSalary],
  );

  const fireEmployee = useCallback(
    actions.action(function* (employeeId: string) {
      (yield execute({ type: "FIRE_EMPLOYEE", employeeId }));
    }),
    [execute],
  );

  const collectLitter = useCallback(
    actions.action(function* (litterId: string) {
      (yield execute({ type: "COLLECT_LITTER", litterId }));
    }),
    [execute],
  );

  const refillWaterCooler = useCallback(actions.action(function* () {
    (yield execute({ type: "REFILL_WATER_COOLER" }));
  }), [execute]);

  const seatFounderAtFrontDesk = useCallback(
    actions.action(function* () { return (yield execute({ type: "SEAT_FOUNDER_AT_FRONT_DESK" })) === "applied"; }),
    [execute],
  );

  const seatFounderInChair = useCallback(
    actions.action(function* (roomInstanceId: string, location: GridPoint, seatId?: string) { return (yield execute({
        type: "SEAT_FOUNDER_IN_CHAIR",
        roomInstanceId,
        location,
        ...(seatId ? { seatId: seatId as LevelThreeBreakSeatId } : {}),
      })) === "applied"; }),
    [execute],
  );

  const describeCharacter = useCallback<DescribeCharacterRequest>(
    (character) => describeFacilityCharacter(stateRef.current, character),
    [],
  );

  const praiseEmployee = useCallback(
    actions.action(function* (employeeId: string) {
      (yield execute({ type: "PRAISE_EMPLOYEE", employeeId }));
    }),
    [execute],
  );

  const moveFounder = useCallback(
    actions.action(function* (destination: GridPoint) { return (yield execute({
        type: "MOVE_FOUNDER",
        destination,
      })) === "applied"; }),
    [execute],
  );

  const bookInspection = useCallback(actions.action(function* () { (yield execute({ type: "BOOK_INSPECTION" })); }), [execute]);
  const cancelInspection = useCallback(actions.action(function* () { (yield execute({ type: "CANCEL_INSPECTION" })); }), [execute]);

  // Session-owned presentation survives shell changes. Persist only the existing acknowledgment.
  const openFinishReport = useCallback(actions.action(function* () {
    if (finishReportOpenRef.current || stateRef.current.facilityLevel !== 5 || !stateRef.current.levelFive?.progress.gameFinished) return;
    resumeAfterFinishRef.current = !stateRef.current.paused;
    finishReportOpenRef.current = true;
    if (!stateRef.current.paused) (yield execute({ type: "SET_PAUSED", paused: true }, { announceReceipt: false }));
    setFinishReportOpen(true);
  }), [execute]);
  const closeFinishReport = useCallback(actions.action(function* () {
    if (!finishReportOpenRef.current) return;
    if (stateRef.current.levelFive?.progress.finishPageAcknowledgedAtFacilityTick === null &&
        (yield execute({ type: "ACKNOWLEDGE_FINISH_PAGE" }, { announceReceipt: false })) !== "applied") return;
    finishReportOpenRef.current = false;
    setFinishReportOpen(false);
    if (resumeAfterFinishRef.current && stateRef.current.paused && !buildMode && !managementMode) {
      (yield execute({ type: "SET_PAUSED", paused: false }, { announceReceipt: false }));
    }
    resumeAfterFinishRef.current = false;
  }), [execute, buildMode, managementMode]);
  useEffect(() => {
    if (state.facilityLevel === 5 && state.levelFive?.progress.gameFinished &&
        state.levelFive.progress.finishPageAcknowledgedAtFacilityTick === null) openFinishReport();
  }, [state.campaignId, state.facilityLevel, state.levelFive?.progress.gameFinished, state.levelFive?.progress.finishPageAcknowledgedAtFacilityTick, openFinishReport]);

  const levelUp = useCallback(actions.action(function* () {
    const status = (yield execute({
      type: "LEVEL_UP",
    }));
    if (status === "applied") {
      setSelectedRoomDefinitionId(null);
    }
  }), [execute]);

  const fastForward = useCallback(actions.action(function* () {
    if (finishReportOpenRef.current) return;
    const status = (yield execute(
      {
        type: "DEV_FAST_FORWARD",
        tickCount:
          PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.development
            .fastForwardTickCount,
      },
      {
        announcementOverride:
          "Development fast-forward applied. Review arrivals, expenses, and patient state.",
      },
    ));
    if (status === "applied") {
      publishSystemNotice(
        "alert.system.testing-mode",
        "Accelerated testing mode advanced facility time.",
      );
    }
  }), [execute, publishSystemNotice]);

  const advanceTutorialResult = useCallback(actions.action(function* () {
    const tutorialEncounter =
      stateRef.current.encounters[TUTORIAL_ENCOUNTER_ID];
    const pendingResult = tutorialEncounter?.pendingResult;
    if (
      tutorialEncounter?.lifecycle !== "active_pending_result" ||
      !pendingResult ||
      stateRef.current.paused
    ) {
      return;
    }

    if (
      stateRef.current.openChartEncounterId === TUTORIAL_ENCOUNTER_ID
    ) {
      (yield execute(
        {
          type: "CLOSE_CHART",
          encounterId: TUTORIAL_ENCOUNTER_ID,
        },
        { announceReceipt: false },
      ));
      setSummaryVisible(false);
    }

    const tickCount = Math.max(
      1,
      pendingResult.dueTick - stateRef.current.facilityTick,
    );
    (yield execute(
      {
        type: "DEV_FAST_FORWARD",
        tickCount,
      },
      {
        announcementOverride:
          "The short tutorial result returned. Pixel Patient is ready in Existing Patients.",
      },
    ));
  }), [execute]);

  const addMoney = useCallback(actions.action(function* () {
    (yield execute(
      {
        type: "DEV_ADD_MONEY",
      },
      {
        announcementOverride: `Added $${PROTOTYPE_DOMAIN_CONTEXT.balanceRelease.development.addMoneyAmount} for prototype testing.`,
      },
    ));
  }), [execute]);

  const runEmergencyGlp1Consultation = useCallback(actions.action(function* () {
    if (buildMode) {
      setAnnouncement(
        "Exit Build Mode before running the emergency consultation.",
      );
      return;
    }
    (yield execute({
      type: "RUN_EMERGENCY_GLP1_CONSULTATION",
    }));
  }), [buildMode, execute]);

  const setAdvertisingLevel = useCallback(
    actions.action(function* (level: number) {
      if (buildMode) {
        showCommandProblem("Exit Build Mode before changing advertising.", "rejection"); setAnnouncement("Exit Build Mode before changing advertising.");
        return;
      }
      (yield execute({
        type: "SET_ADVERTISING_LEVEL",
        level,
      }));
    }),
    [buildMode, execute],
  );

  const setServiceAppointmentsEnabled = useCallback(
    actions.action(function* (enabled: boolean) {
      (yield execute({ type: "SET_SERVICE_APPOINTMENTS_ENABLED", enabled }));
    }),
    [execute],
  );

  const startLaboratoryProcessing = useCallback(actions.action(function* () {
    (yield execute({
      type: "START_SERVICE_OPERATION",
      incomeLineId: "income.laboratory_processing",
      actorKind: "remote",
    }));
  }), [execute]);

  const togglePause = useCallback(actions.action(function* () {
    if (finishReportOpenRef.current) { showCommandProblem("Close the finish report before resuming facility time.", "rejection"); setAnnouncement("Close the finish report before resuming facility time."); return; }
    if (buildMode || managementMode) {
      setAnnouncement(
        buildMode
          ? "Exit Build Mode before resuming facility time."
          : "Exit Management Mode before resuming facility time.",
      );
      return;
    }
    const current = stateRef.current;
    if (cloud && current.paused && !cloud.coordinator.resume()) {
      showCommandProblem("Check the account save before resuming.", "rejection"); setAnnouncement("Check the account save before resuming."); return;
    }
    (yield execute({
      type: "SET_PAUSED",
      paused: !current.paused,
    }));
  }), [buildMode, cloud, execute, managementMode]);

  const setSimulationSpeed = useCallback(
    actions.action(function* (speed: SimulationSpeed) {
      if (finishReportOpenRef.current) return;
      if (buildMode || managementMode) {
        setAnnouncement(
          buildMode
            ? "Exit Build Mode before changing facility speed."
            : "Exit Management Mode before changing facility speed.",
        );
        return;
      }
      (yield execute({
        type: "SET_SIMULATION_SPEED",
        speed,
      }));
    }),
    [buildMode, execute, managementMode],
  );

  const saveAndPause = useCallback((): PrototypeSaveResult => {
    usage?.endSession();
    cameraPreferencesRef.current!.flush();
    if (cloud) {
      void cloud.saveAndClose(PROTOTYPE_DOMAIN_CONTEXT);
      setAnnouncement("Account save is pending. Wait for account confirmation before closing.");
      return { ok: false, failure: { category: "unavailable", operation: "write", name: "CloudConfirmationRequired",
        message: "Account save is pending. Wait for account confirmation before closing." } };
    }
    if (localJournalRequired && !localJournalRef.current) return { ok: false, failure: { category: "unavailable", operation: "write",
      name: "LocalJournalOpening", message: "Preparing your device save. Try Save & Close again in a moment." } };
    if (localJournalRef.current && !localJournalRef.current.canAccept) {
      void localJournalRef.current.durable().then(ok => { if (ok) setAnnouncement("Device saving recovered. Try Save & Close again."); });
      return { ok: false, failure: { category: "unavailable", operation: "write", name: "LocalJournalRetry",
        message: "Retrying your device save. Keep the app open, then try Save & Close again." } };
    }
    if (!stateRef.current.paused) {
      execute(
        { type: "SET_PAUSED", paused: true },
        {
          announcementOverride:
              localJournalRequired ? "Saving on this device…" : "Campaign saved and paused. It is safe to close this tab.",
        },
      );
      if (localJournalRef.current?.dirty) {
        void localJournalRef.current.durable();
        return { ok: false, failure: { category: "unavailable", operation: "write", name: "LocalCommitPending", message: "Device save is pending." } };
      }
      const result = lastSaveResultRef.current;
      const saved = lastSaveSucceededRef.current;
      publishSystemNotice(
        saved ? "alert.system.saved" : "alert.system.save-failed",
        saved
          ? "Campaign saved and paused. It is safe to close this tab."
        : result.ok
          ? "Save failed. Keep the game open and try again."
          : describePrototypeStorageFailure(result.failure),
      );
      return result;
    }
    if (localJournalRef.current?.dirty) {
      void localJournalRef.current.durable();
      return { ok: false, failure: { category: "unavailable", operation: "write", name: "LocalCommitPending", message: "Device save is pending." } };
    }
    if (localJournalRef.current) { lastSaveSucceededRef.current = true; lastSaveResultRef.current = { ok: true, profileCharacters: 0 }; }
    const saved = localJournalRef.current ? true : persistActiveState(stateRef.current);
    const result = lastSaveResultRef.current;
    publishSystemNotice(
      saved ? "alert.system.saved" : "alert.system.save-failed",
      saved
        ? "Campaign saved and paused. It is safe to close this tab."
      : result.ok
        ? "Save failed. Keep the game open and try again."
        : describePrototypeStorageFailure(result.failure),
    );
    return result;
  }, [cloud, execute, persistActiveState, publishSystemNotice, usage, attemptSaveProfile, stageActiveState]);

  const localClosingRef = useRef<Promise<PrototypeSaveResult> | null>(null);
  const saveAndPauseDurably = useCallback((): Promise<PrototypeSaveResult> => {
    if (!localJournalRequired) return Promise.resolve(saveAndPause());
    if (localClosingRef.current) return localClosingRef.current;
    localClosingRef.current = (async (): Promise<PrototypeSaveResult> => {
      try {
        const journal = await cloudCheckDeadline(localJournalOpeningRef.current ?? Promise.resolve(null));
        if (!journal || !await cloudCheckDeadline(journal.durable())) throw new Error("Device commit failed");
        if (!stateRef.current.paused) execute({ type: "SET_PAUSED", paused: true }, { announcementOverride: "Saving on this device…" });
        if (!await cloudCheckDeadline(journal.durable())) throw new Error("Device commit failed");
        return saveAndPause();
      } catch (error) {
        problemDiagnostics.error("local-save-close", error);
        return { ok: false, failure: { category: "unavailable", operation: "write", name: "LocalCommitFailed", message: "Device saving needs attention. Keep the app open and retry." } };
      }
    })().finally(() => { localClosingRef.current = null; });
    return localClosingRef.current;
  }, [localJournalRequired, saveAndPause, execute]);

  const runClinicAlertAction = useCallback(actions.action(function* (action: ClinicAlertAction) {
    const problem = getClinicAlertActionProblem(stateRef.current, action);
    if (problem) return { ok: false, reason: problem };
    if (action.kind === "save_and_pause") {
      const result = saveAndPause();
      return result.ok ? { ok: true } : { ok: false, reason: describePrototypeStorageFailure(result.failure) };
    }
    if (action.kind === "place_room" || action.kind === "restore_access" || action.kind === "train_employee" || action.kind === "show_goals") return { ok: true };
    if (action.kind === "open_discussion") {
      if (buildMode) {
        const access = getFacilityAccessValidation(stateRef.current);
        if (!access.valid) return { ok: false, reason: access.reason ?? "Finish the room access changes before opening a discussion." };
        (yield* exitBuildMode.steps());
      }
      (yield* openEmployeeDiscussion.steps(action.discussionId));
      return stateRef.current.openEmployeeDiscussionId === action.discussionId ? { ok: true } : { ok: false, reason: lastCommandReceiptRef.current?.message ?? "The discussion could not be opened." };
    }
    if (action.kind === "open_chart") {
      if (buildMode) {
        const access = getFacilityAccessValidation(stateRef.current);
        if (!access.valid) return { ok: false, reason: access.reason ?? "Finish the room access changes before opening a chart." };
        (yield* exitBuildMode.steps());
      }
      (yield* openPatient.steps(action.encounterId));
      return stateRef.current.openChartEncounterId === action.encounterId ? { ok: true } :
        { ok: false, reason: lastCommandReceiptRef.current?.message ?? "The chart could not be opened." };
    }
    const command = clinicAlertCommand(action, nextInstanceId("employee.instance", stateRef.current.employees.map((employee) => employee.id)));
    if (!command) return { ok: false, reason: "This action is no longer available." };
    // Build undo stores whole-state snapshots. Include every tray mutation so
    // undoing an older room edit cannot silently erase a later clinic fix.
    const status = buildMode ? (yield* executeBuildCommand.steps(command)) : (yield execute(command));
    return status === "applied" ? { ok: true } : { ok: false, reason: lastCommandReceiptRef.current?.message ?? "The clinic could not apply this action." };
  }), [buildMode, execute, executeBuildCommand, exitBuildMode, openPatient, openEmployeeDiscussion, saveAndPause]);

  const clearLocalCampaigns = useCallback((): boolean => {
    if (cloud) { setAnnouncement("Use the account controls to manage account saves and recovery copies."); return false; }
    // This must happen before deleting keys: pagehide/unmount can otherwise
    // synchronously put the in-memory whole-profile snapshot back.
    campaignWriteGateRef.current.suppress();
    cameraPreferencesRef.current!.discard();
    cancelScheduledAutosave();
    pendingAutosaveProfileRef.current = null;
    const result = clearPrototypeCampaignStorage(accountId);
    if (!result.ok) {
      publishSystemNotice(
        "alert.system.save-failed",
        `Local campaigns were not cleared. ${describePrototypeStorageFailure(result.failure)}`,
      );
      return false;
    }
    window.location.reload();
    return true;
  }, [cancelScheduledAutosave, cloud, publishSystemNotice]);

  const switchCampaign = useCallback((campaignId: string) => {
    if (cloud) { void cloud.switchCampaign(campaignId, PROTOTYPE_DOMAIN_CONTEXT); return; }
    const currentProfile = profileRef.current;
    const selectedCampaign = currentProfile.campaigns.find(
      (campaign) => campaign.campaignId === campaignId,
    );
    if (!selectedCampaign || selectedCampaign.status !== "resumable") {
      setAnnouncement("That local campaign could not be found.");
      return;
    }
    if (campaignId === currentProfile.activeCampaignId) {
      setAnnouncement(`${selectedCampaign.name} is already open.`);
      return;
    }

    cancelScheduledAutosave();
    pendingAutosaveProfileRef.current = null;
    const nextProfile = selectLocalCampaign(
      currentProfile,
      campaignId,
    );
    profileRef.current = nextProfile;
    setProfile(nextProfile);
    stateRef.current = selectedCampaign.state;
    setState(selectedCampaign.state);
    finishReportOpenRef.current = false;
    resumeAfterFinishRef.current = false;
    setFinishReportOpen(false);
    setAcknowledgedTutorialStepIds(
      new Set(
        (nextProfile.tutorialDailyRoutineTipAcknowledgments[campaignId] ?? []).map(
          (tipId) => `${campaignId}:${tipId}`,
        ),
      ),
    );
    setSelectedRoomDefinitionId(null);
    setSelectedRoomInstanceId(null);
    setMovingRoomInstanceId(null);
    setPlacementOrientation(0);
    setBuildMode(false);
    setManagementMode(false);
    buildHistoryRef.current = [];
    buildHistoryLabelsRef.current = [];
    setBuildUndoCount(0);
    setBuildUndoLabel(null);
    setBuildExitBlockedReason(null);
    setFacilityCameraView(cameraPreferencesRef.current!.restore(campaignId,
      getInitialFacilityCamera(selectedCampaign.state)));
    setSummaryVisible(false);
    if (localJournalRequired) {
      const previous = localJournalOpeningRef.current, generation = ++localJournalGenerationRef.current;
      localJournalRef.current = null; setLocalPreparation("checking");
      const opening = (async () => {
        if (previous) { const journal = await previous; if (!await journal.durable()) throw new Error("Device commit failed"); journal.stop(); }
        return makeLocalJournal(nextProfile);
      })();
      localJournalOpeningRef.current = opening;
      void opening.then(journal => { if (generation === localJournalGenerationRef.current) { localJournalRef.current = journal; journal.record(profileRef.current); showCommandProblem(null); setLocalPreparation("ready"); setAnnouncement(`${selectedCampaign.name} opened. Its learning history is unchanged.`); } })
        .catch(error => { if (generation !== localJournalGenerationRef.current) return; setLocalPreparation("failed"); problemDiagnostics.error("local-journal-switch", error); showCommandProblem("Device saving could not open this clinic. Send a problem report."); });
      setAnnouncement(`Opening ${selectedCampaign.name}…`); return;
    }
    const saveResult = attemptSaveProfile(nextProfile);
    const saved = saveResult.ok;
    saveWarningShownRef.current = !saved;
    publishSystemNotice(
      saved
        ? "alert.system.campaign-restored"
        : "alert.system.save-failed",
      saved
        ? `${selectedCampaign.name} opened. Its learning history is unchanged.`
        : `${selectedCampaign.name} opened, but ${describePrototypeStorageFailure(saveResult.failure)}`,
    );
  }, [attemptSaveProfile, cancelScheduledAutosave, cloud, publishSystemNotice, localJournalRequired, makeLocalJournal]);

  const tutorialIntroDismissed =
    profile.tutorialIntroDismissedCampaignIds.includes(state.campaignId);
  const tutorialStep = createTutorialStepView({
    state,
    tutorialsEnabled,
    introDismissed: tutorialIntroDismissed,
    acknowledgedStepIds: acknowledgedTutorialStepIds,
    dailyRoutineTipsStarted:
      profile.tutorialDailyRoutinePauseByCampaign[state.campaignId] !==
      undefined,
    buildMode,
    selectedRoomDefinitionId,
    selectedRoomInstanceId,
    summaryVisible,
    managementMode,
    exposedTopicIds: [...campaignGuidance.exposedTopicIds, ...Object.keys(state.alertHumor.guidanceTips?.topicActivity ?? {})],
    buildExitBlockedIssues,
  });
  const tutorialTargetEncounter =
    tutorialStep?.patientEncounterId
      ? state.encounters[tutorialStep.patientEncounterId] ?? null
      : null;
  guidanceContextRef.current = { blockedTopicIds: tutorialStep?.topicIds ?? [],
    attentionBlocked: referencePauseLocked || finishReportOpen || buildMode || managementMode || tutorialStep?.target === "answer-choices" || tutorialStep?.target === "chart-feedback" };

  const recordTutorialTopicExposure = useCallback(actions.action(function* (topicIds: readonly string[]) {
    const unseen = topicIds.filter((id) => stateRef.current.alertHumor.guidanceTips?.topicActivity?.[id]?.exposedAtTick === undefined);
    if (unseen.length) (yield execute({type: "RECORD_GUIDANCE_TOPIC_EXPOSURE", topicIds: unseen}, {announceReceipt: false, announceEvents: false}));
  }), [execute]);

  useEffect(() => { recordTutorialTopicExposure(campaignGuidance.exposedTopicIds); },
    [state.campaignId, campaignGuidance.exposedTopicIds.join("|"), recordTutorialTopicExposure]);

  useEffect(() => {
    if (
      state.alertHumor.alertsTutorialAcknowledgedAtTick !== null ||
      state.facilityLevel < 1 && ![TUTORIAL_ENCOUNTER_ID, SECOND_TUTORIAL_ENCOUNTER_ID]
        .every((id) => state.encounters[id]?.lifecycle === "resolved")
    ) {
      return;
    }
    execute(
      { type: "ACKNOWLEDGE_ALERTS_TUTORIAL" },
      { announceReceipt: false, announceEvents: false },
    );
  }, [
    execute,
    state.facilityLevel,
    state.alertHumor.alertsTutorialAcknowledgedAtTick,
    state.encounters,
  ]);

  const persistTutorialProfile = useCallback(
    (
      nextProfile: LocalPrototypeProfile,
      successAnnouncement: string,
    ) => {
      if (cloud && !cloud.canExecuteAction) { showCommandProblem("Check the account save before changing guidance.", "rejection"); return; }
      cancelScheduledAutosave();
      pendingAutosaveProfileRef.current = null;
      profileRef.current = nextProfile;
      setProfile(nextProfile);
      if (cloud) { cloud.updateMetadata(cloudCampaignMetadata(nextProfile)); setAnnouncement(successAnnouncement); return; }
      if (localJournalRef.current) {
        try { localJournalRef.current.record(nextProfile); }
        catch (error) { problemDiagnostics.error("guidance-journal", error); showCommandProblem("Device saving needs attention. Send a problem report."); return; }
        void localJournalRef.current.durable().then(saved => {
          saveWarningShownRef.current = !saved;
          setAnnouncement(saved ? successAnnouncement : `${successAnnouncement} Device saving needs attention.`);
        });
        return;
      }
      const saveResult = attemptSaveProfile(nextProfile);
      const saved = saveResult.ok;
      saveWarningShownRef.current = !saved;
      setAnnouncement(
        saved
          ? successAnnouncement
          : `${successAnnouncement} ${describePrototypeStorageFailure(saveResult.failure)}`,
      );
    },
    [attemptSaveProfile, cancelScheduledAutosave, cloud],
  );

  useEffect(() => {
    if (state.facilityLevel < 1 || profile.tutorialGuidanceByCampaign?.[state.campaignId]?.mode === "complete") return;
    const currentProfile = profileRef.current;
    const guidance = getCampaignTutorialGuidance(currentProfile, { campaignId: state.campaignId, state });
    persistTutorialProfile({ ...currentProfile, tutorialGuidanceByCampaign: {
      ...currentProfile.tutorialGuidanceByCampaign, [state.campaignId]: guidance,
    } }, "First-shift guidance complete. Help and contextual tips remain available.");
    if (currentProfile.tutorialGuidanceByCampaign?.[state.campaignId]?.mode === "guided") {
      publishSystemNotice("alert.system.first-shift-complete", "You're running the clinic now. Waiting and Existing Patients hold the work. Needs you flags live problems; Around the clinic supplies tips and commentary.");
    }
  }, [persistTutorialProfile, publishSystemNotice, profile.tutorialGuidanceByCampaign, state.campaignId, state.facilityLevel]);

  useEffect(() => {
    const campaignId = state.campaignId;
    const previousPaused = profile.tutorialDailyRoutinePauseByCampaign[campaignId];
    const transition = getDailyRoutinePauseTransition({
      activeTipId: tutorialStep?.id,
      previousPaused,
      currentlyPaused: state.paused,
      modeLocksPause: managementMode || buildMode || referencePauseLocked,
    });
    if (transition === "none" || transition === "defer-release") return;
    if (transition === "release-keep-paused" && !state.paused) {
      execute({ type: "SET_PAUSED", paused: true }, { announceReceipt: false });
    }
    if (transition === "release-resume" && state.paused) {
      // Persist resumed time while the owner still exists. If the page exits
      // between these writes, the next session can safely finish the release.
      execute(
        { type: "SET_PAUSED", paused: false },
        { announceReceipt: false },
      );
    }
    const currentProfile = profileRef.current;
    const { [campaignId]: _, ...remainingPauses } =
      currentProfile.tutorialDailyRoutinePauseByCampaign;
    persistTutorialProfile(
      {
        ...currentProfile,
        tutorialDailyRoutinePauseByCampaign: remainingPauses,
      },
      transition === "release-keep-paused"
        ? "Tutorial guidance closed. The clinic remains paused."
        : "Tutorial guidance closed. Facility operations resumed.",
    );
  }, [buildMode, execute, managementMode, referencePauseLocked, persistTutorialProfile, profile, state.campaignId, state.paused, tutorialStep]);

  const acknowledgeTutorialTip = useCallback((stepId: string) => {
    const campaignId = stateRef.current.campaignId;
    const currentProfile = profileRef.current;
    const existing = currentProfile.tutorialDailyRoutineTipAcknowledgments[campaignId] ?? [];
    if (!existing.includes(stepId)) {
      persistTutorialProfile(
        {
          ...currentProfile,
          tutorialDailyRoutineTipAcknowledgments: {
            ...currentProfile.tutorialDailyRoutineTipAcknowledgments,
            [campaignId]: [...existing, stepId],
          },
        },
        "Tutorial tip acknowledged.",
      );
    }
    setAcknowledgedTutorialStepIds((current) => new Set([...current, `${campaignId}:${stepId}`]));
  }, [persistTutorialProfile]);

  const dismissTutorialIntro = useCallback(() => {
    const currentProfile = profileRef.current;
    if (
      currentProfile.tutorialIntroDismissedCampaignIds.includes(
        stateRef.current.campaignId,
      )
    ) {
      return;
    }
    persistTutorialProfile(
      {
        ...currentProfile,
        tutorialIntroDismissedCampaignIds: [
          ...currentProfile.tutorialIntroDismissedCampaignIds,
          stateRef.current.campaignId,
        ],
      },
      "Tutorial introduction dismissed. The patient chart remains highlighted.",
    );
  }, [persistTutorialProfile]);

  const setTutorialsEnabled = useCallback(
    (enabled: boolean) => {
      const currentProfile = profileRef.current;
      const campaign = { campaignId: stateRef.current.campaignId, state: stateRef.current };
      const guidance = getCampaignTutorialGuidance(currentProfile, campaign);
      persistTutorialProfile(
        {
          ...currentProfile,
          tutorialGuidanceByCampaign: {
            ...currentProfile.tutorialGuidanceByCampaign,
            [campaign.campaignId]: { ...guidance, mode: campaign.state.facilityLevel >= 1 ? "complete" : enabled ? "guided" : "off" },
          },
        },
        enabled
          ? "Guidance shown for this clinic's current work."
          : "Guidance skipped in this clinic. Help and contextual tips remain available.",
      );
    },
    [persistTutorialProfile],
  );

  const openTutorialPatient = useCallback(actions.action(function* () {
    if (tutorialTargetEncounter) {
      (yield* openPatient.steps(tutorialTargetEncounter.id));
    }
  }), [openPatient, tutorialTargetEncounter]);

  const performTutorialAction = useCallback(
    actions.action(function* (actionId: TutorialActionId) {
      switch (actionId) {
        case "open-first-chart":
          (yield* openPatient.steps(TUTORIAL_ENCOUNTER_ID));
          return;
        case "focus-first-chart":
          dismissTutorialIntro();
          return;
        case "complete-tutorial":
          setTutorialsEnabled(false);
          return;
        case "acknowledge-step":
          if (!tutorialStep) {
            return;
          }
          if (tutorialStep.id === "alerts-tour") {
            (yield execute({ type: "ACKNOWLEDGE_ALERTS_TUTORIAL" }));
          }
          if (isDailyRoutineTipId(tutorialStep.id) || isClinicControlsTutorialStepId(tutorialStep.id)) {
            acknowledgeTutorialTip(tutorialStep.id);
            return;
          }
          setAcknowledgedTutorialStepIds((current) => {
            const key = `${stateRef.current.campaignId}:${tutorialStep.id}`;
            if (current.has(key)) {
              return current;
            }
            return new Set([...current, key]);
          });
          return;
        case "open-management":
          (yield* enterManagementMode.steps());
          return;
        case "advance-first-result":
          (yield* advanceTutorialResult.steps());
          return;
        case "open-ready-chart":
          (yield* openPatient.steps(TUTORIAL_ENCOUNTER_ID));
          return;
        case "acknowledge-feedback":
          (yield* acknowledgeTerminalFeedback.steps());
          if (tutorialStep) {
            setAcknowledgedTutorialStepIds((current) => {
              const key = `${stateRef.current.campaignId}:${tutorialStep.id}`;
              return current.has(key)
                ? current
                : new Set([...current, key]);
            });
          }
          return;
        case "resolve-chart":
          (yield* fileChart.steps());
          return;
        case "open-second-chart":
          (yield* openPatient.steps(SECOND_TUTORIAL_ENCOUNTER_ID));
          return;
        case "enter-build-mode":
          (yield* enterBuildMode.steps());
          return;
        case "select-exam-room":
          beginPlacement("room.examination");
          return;
        case "exit-build-mode":
          (yield* exitBuildMode.steps());
          return;
        case "level-up":
          (yield* levelUp.steps());
          return;
      }
    }),
    [
      acknowledgeTerminalFeedback,
      acknowledgeTutorialTip,
      advanceTutorialResult,
      beginPlacement,
      closeChart,
      dismissTutorialIntro,
      enterBuildMode,
      exitBuildMode,
      fileChart,
      levelUp,
      openPatient,
      setTutorialsEnabled,
      tutorialStep,
    ],
  );

  const campaigns = profile.campaigns
    .map((campaign) => ({
      campaignId: campaign.campaignId,
      name: campaign.name,
      createdAtRealMs: campaign.createdAtRealMs,
      facilityLevel: campaign.state.facilityLevel,
      fsrsReviewCount: learningReviewCount(campaign.state.learningHistories, Boolean(cloud?.usesOperationalEngine && Object.isFrozen(campaign.state))),
      active: campaign.campaignId === profile.activeCampaignId,
      status: campaign.status,
    }))
    .sort(
      (left, right) =>
        Number(right.active) - Number(left.active) ||
        right.createdAtRealMs - left.createdAtRealMs,
    );

  return {
    localPreparation,
    cloudSession: cloud,
    cloudSyncView: cloud?.syncView ?? null,
    saveCloudAndClose: cloud ? () => cloud.saveAndClose(PROTOTYPE_DOMAIN_CONTEXT) : null,
    profile,
    state,
    campaigns,
    tutorialsEnabled,
    tutorialTargetEncounterId: tutorialTargetEncounter?.id ?? null,
    tutorialStep,
    selectedRoomDefinitionId,
    selectedRoomInstanceId,
    placementOrientation,
    buildMode,
    managementMode,
    buildUndoCount,
    buildUndoLabel,
    movingRoomInstanceId,
    remodelBlueprint: blueprint.view, remodelGhosts: blueprint.ghosts,
    buildExitBlockedReason,
    buildExitBlockedIssues,
    facilityCamera,
    summaryVisible,
    announcement,
    systemNotices,
    runClinicAlertAction,
    questionReviewFlags,
    togglePause,
    setSimulationSpeed,
    openPatient,
    openEmployeeDiscussion,
    closeEmployeeDiscussion,
    answerEmployeeDiscussion,
    acknowledgeEmployeeDiscussion,
    fileEmployeeDiscussion,
    closeChart,
    submitAnswer,
    flagQuestionForReview,
    setQuestionReviewStatus,
    acknowledgeTerminalFeedback,
    toggleSummary,
    fileChart,
    beginPlacement,
    cancelPlacement,
    rotatePlacement,
    placeRoom,
    mobileBuildActions: { setHistoryLimit: setMobileBuildHistoryLimit, previewPlacement: previewMobileRoom, previewHallway: previewMobileHallwayCells,
      previewDoor: previewMobileDoorRequest, commitHallway: commitMobileHallway },
    enterBuildMode,
    exitBuildMode,
    enterManagementMode,
    exitManagementMode,
    selectRoom,
    sellSelectedRoom,
    upgradeSelectedRoom,
    upgradeRoom,
    beginMoveSelectedRoom,
    placeDoor,
    removeDoor,
    undoBuildAction,
    setFacilityCamera,
    hireStaff,
    trainEmployee,
    decreaseEmployeeSalary,
    increaseEmployeeSalary,
    fireEmployee,
    collectLitter,
    refillWaterCooler,
    seatFounderAtFrontDesk,
    seatFounderInChair,
    describeCharacter,
    praiseEmployee,
    moveFounder,
    levelUp,
    bookInspection,
    cancelInspection,
    finishReportOpen,
    openFinishReport,
    closeFinishReport,
    fastForward,
    advanceTutorialResult,
    addMoney,
    runEmergencyGlp1Consultation,
    setAdvertisingLevel,
    setServiceAppointmentsEnabled,
    startLaboratoryProcessing,
    switchCampaign,
    openTutorialPatient,
    dismissTutorialIntro,
    performTutorialAction,
    setTutorialsEnabled,
    setReferencePauseLocked,
    recordTutorialTopicExposure,
    saveAndPause,
    saveAndPauseDurably,
    saveForFirstShiftReplay: () => saveAndPause().ok ? profileRef.current : null,
    clearLocalCampaigns,
  };
}
