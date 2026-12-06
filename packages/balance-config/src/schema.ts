import { z } from "zod";
import { MAX_PAY_STRAIN_POINTS, STAFF_WELFARE_POLICY } from "./staff-welfare";

const stableIdSchema = z
  .string()
  .min(3)
  .max(120)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, "Use a stable lowercase identifier.");

export const facilityLevelSchema = z.union([
  z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5),
]);

/** Presentation/operational eligibility, never disease-selection weights. */
export const patientEligibilitySchema = z.discriminatedUnion("population", [
  z.object({ population: z.literal("adult") }).strict(),
  z.object({
    population: z.literal("pediatric"),
    minimumAgeYears: z.number().int().min(5).max(17),
    maximumAgeYears: z.number().int().min(5).max(17),
    requiresParent: z.literal(true),
    clinicalScope: z.literal("outpatient"),
  }).strict().superRefine((eligibility, context) => {
    if (eligibility.minimumAgeYears > eligibility.maximumAgeYears) {
      context.addIssue({ code: "custom", message: "Patient age eligibility bounds are inverted.", path: ["maximumAgeYears"] });
    }
  }),
]);

/** Binding M0 finish requirements; MRI and Pediatric Waiting are not witnesses. */
export const facilityCompletionWitnessIdSchema = z.enum([
  "pediatric_visit_with_parent",
  "wound_ostomy_care_visit",
]);

export const roomOrientationSchema = z.union([
  z.literal(0),
  z.literal(90),
  z.literal(180),
  z.literal(270),
]);

export const cardinalDirectionSchema = z.enum([
  "north",
  "east",
  "south",
  "west",
]);

export const serviceRouteDefinitionSchema = z
  .object({
    id: stableIdSchema,
    displayName: z.string().min(1).max(160),
    durationTicks: z.number().int().positive(),
    satisfactionOnResult: z.number().int().min(-20).max(20).default(0),
    requiredCapabilityId: stableIdSchema.nullable(),
    requiredCapabilityIds: z.array(stableIdSchema).default([]),
    resourceRequirements: z
      .array(
        z
          .object({
            roomDefinitionId: stableIdSchema,
            staffRoleDefinitionId: stableIdSchema.nullable(),
          })
          .strict(),
      )
      .default([]),
    /**
     * An optional clinician-capacity requirement. The named employee role is
     * preferred, while the Founder can be selected only when explicitly
     * allowed by the route. This is operational simulation data, not a
     * statement about clinical supervision requirements.
     */
    providerRequirement: z
      .object({
        preferredEmployeeStaffRoleDefinitionId: stableIdSchema,
        founderEligible: z.boolean(),
      })
      .strict()
      .nullable()
      .default(null),
    timingPhases: z
      .array(
        z
          .object({
            id: stableIdSchema,
            durationTicks: z.number().int().positive(),
            resourceBound: z.boolean(),
          })
          .strict(),
      )
      .default([]),
    preference: z.number().int().nonnegative(),
    patientTravel: z
      .object({
        originRoomDefinitionId: stableIdSchema,
        destinationRoomDefinitionId: stableIdSchema,
        roundTrip: z.literal(true),
      })
      .strict()
      .nullable()
      .default(null),
    patientRemainsOnsite: z.literal(true).optional(),
    patientEligibility: patientEligibilitySchema.optional(),
  })
  .strict()
  .superRefine((route, context) => {
    if (route.patientRemainsOnsite && route.patientTravel) {
      context.addIssue({
        code: "custom",
        message:
          "A stationary onsite route cannot also define patient travel.",
        path: ["patientRemainsOnsite"],
      });
    }
    if (route.timingPhases.length === 0) {
      return;
    }
    const phaseDuration = route.timingPhases.reduce(
      (total, phase) => total + phase.durationTicks,
      0,
    );
    if (phaseDuration !== route.durationTicks) {
      context.addIssue({
        code: "custom",
        message:
          "Nonempty route timing phases must sum exactly to durationTicks.",
        path: ["timingPhases"],
      });
    }
  });

export const serviceDefinitionSchema = z
  .object({
    id: stableIdSchema,
    displayName: z.string().min(1).max(160),
    routes: z.array(serviceRouteDefinitionSchema).min(1),
    patientEligibility: patientEligibilitySchema.optional(),
  })
  .strict()
  .superRefine((service, context) => {
    const routeIds = new Set<string>();
    service.routes.forEach((route, index) => {
      if (routeIds.has(route.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate service route ID: ${route.id}`,
          path: ["routes", index, "id"],
        });
      }
      routeIds.add(route.id);
    });
  });

export const answerChoiceTimingProfileSchema = z
  .object({
    id: stableIdSchema,
    durationTicks: z.number().int().positive(),
    /** Optional existing service used only to compute a live preview. */
    serviceId: stableIdSchema.nullable().default(null),
    /** Editorial simulation timing only; never a clinical turnaround claim. */
    displayName: z.string().min(1).max(160),
  })
  .strict();

export const roomDefinitionSchema = z
  .object({
    id: stableIdSchema,
    displayName: z.string().min(1).max(160),
    kind: z.enum(["room", "hallway"]),
    unlockFacilityLevel: facilityLevelSchema,
    patientEligibility: patientEligibilitySchema.optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    defaultDoorSide: cardinalDirectionSchema.nullable(),
    constructionCost: z.number().int().nonnegative(),
    /** Legacy rooms may remain loadable without being offered for new construction. */
    buildable: z.boolean().default(true),
    upkeepPerExpenseInterval: z.number().int().nonnegative(),
    satisfactionOnBuild: z.number().int().min(0).max(20),
    workloadLimitContribution: z.number().int().nonnegative(),
    maximumInstances: z.number().int().positive().nullable(),
    maximumUpgradeLevel: z.number().int().min(1).max(5),
    upgradeCosts: z.array(z.number().int().nonnegative()).max(4),
    upkeepPerUpgradeLevel: z.number().int().nonnegative(),
    workloadLimitContributionPerUpgradeLevel: z
      .number()
      .int()
      .nonnegative(),
    serviceDurationReductionPercentPerUpgradeLevel: z
      .number()
      .int()
      .min(0)
      .max(20),
    requiredRoomDefinitionIds: z.array(stableIdSchema),
    capabilityIds: z.array(stableIdSchema),
    navigation: z
      .object({
        /**
         * Coordinates are stored in the definition's unrotated local space.
         * The domain rotates them with the room instance.
         */
        blockedTiles: z.array(
          z.object({
            x: z.number().int().nonnegative(),
            y: z.number().int().nonnegative(),
          }),
        ),
        endpointOnlyTiles: z
          .array(
            z.object({
              x: z.number().int().nonnegative(),
              y: z.number().int().nonnegative(),
            }),
          )
          .optional(),
        dynamicBlockers: z
          .array(
            z.object({
              fixtureId: z.string().min(1),
              tiles: z.array(z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() })),
              doorSlots: z.array(z.object({
                side: z.enum(["north", "east", "south", "west"]),
                offset: z.number().int().nonnegative(),
              })),
            }),
          )
          .optional(),
        allowedDoorSlots: z
          .array(z.object({
            side: z.enum(["north", "east", "south", "west"]),
            offset: z.number().int().nonnegative(),
          }))
          .optional(),
        doorThresholdExceptions: z
          .array(z.object({
            side: z.enum(["north", "east", "south", "west"]),
            offset: z.number().int().nonnegative(),
          }))
          .optional(),
        primaryAnchor: z
          .object({
            x: z.number().int().nonnegative(),
            y: z.number().int().nonnegative(),
          })
          .nullable(),
        waitingAnchors: z.array(
          z.object({
            x: z.number().int().nonnegative(),
            y: z.number().int().nonnegative(),
          }),
        ),
        companionSeats: z.array(z.object({
          id: z.string().min(1),
          kind: z.literal("armchair"),
          anchor: z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }),
          facing: z.enum(["north", "east", "south", "west"]),
        }).strict()).optional(),
        standingWaitingAnchors: z
          .array(z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }))
          .optional(),
        staffAnchor: z
          .object({
            x: z.number().int().nonnegative(),
            y: z.number().int().nonnegative(),
          })
          .nullable(),
        patientCareAnchor: z
          .object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() })
          .nullable()
          .optional(),
        clinicianCareAnchor: z
          .object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() })
          .nullable()
          .optional(),
        careStations: z.array(z.object({
          id: z.string().min(1),
          kind: z.literal("periop_bed"),
          patientAnchor: z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }),
          facing: z.enum(["north", "east", "south", "west"]),
        })).optional(),
        sharedStaffAnchor: z
          .object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() })
          .nullable()
          .optional(),
        publicWaitingArea: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((room, context) => {
    if (room.upgradeCosts.length !== room.maximumUpgradeLevel - 1) {
      context.addIssue({
        code: "custom",
        message:
          "A room needs exactly one upgrade cost for every level after Level 1.",
        path: ["upgradeCosts"],
      });
    }
    if (room.kind === "hallway" && room.defaultDoorSide !== null) {
      context.addIssue({
        code: "custom",
        message: "Hallway tiles do not have a door side.",
        path: ["defaultDoorSide"],
      });
    }
    const navigation = room.navigation;
    if (navigation) {
      const inBounds = (point: { x: number; y: number }) =>
        point.x < room.width && point.y < room.height;
      const key = (point: { x: number; y: number }) =>
        `${point.x},${point.y}`;
      const blocked = new Set(
        navigation.blockedTiles.map((point) => key(point)),
      );
      const endpoints = new Set(
        (navigation.endpointOnlyTiles ?? []).map((point) => key(point)),
      );
      const seenBlocked = new Set<string>();
      navigation.blockedTiles.forEach((point, index) => {
        if (!inBounds(point)) {
          context.addIssue({
            code: "custom",
            message: "A blocked navigation tile is outside the room footprint.",
            path: ["navigation", "blockedTiles", index],
          });
        }
        const pointKey = key(point);
        if (seenBlocked.has(pointKey)) {
          context.addIssue({
            code: "custom",
            message: "Blocked navigation tiles must be unique.",
            path: ["navigation", "blockedTiles", index],
          });
        }
        seenBlocked.add(pointKey);
      });
      const seenEndpoints = new Set<string>();
      (navigation.endpointOnlyTiles ?? []).forEach((point, index) => {
        const pointKey = key(point);
        if (!inBounds(point) || !blocked.has(pointKey)) {
          context.addIssue({
            code: "custom",
            message: "An endpoint-only tile must be an in-bounds blocked tile.",
            path: ["navigation", "endpointOnlyTiles", index],
          });
        }
        if (seenEndpoints.has(pointKey)) {
          context.addIssue({
            code: "custom",
            message: "Endpoint-only navigation tiles must be unique.",
            path: ["navigation", "endpointOnlyTiles", index],
          });
        }
        seenEndpoints.add(pointKey);
      });
      (navigation.dynamicBlockers ?? []).forEach((dynamic, dynamicIndex) => {
        dynamic.tiles.forEach((point, tileIndex) => {
          if (!blocked.has(key(point))) {
            context.addIssue({
              code: "custom",
              message: "A dynamic blocker tile must also be a blocked tile.",
              path: ["navigation", "dynamicBlockers", dynamicIndex, "tiles", tileIndex],
            });
          }
        });
      });
      const validateDoorSlot = (
        slot: { side: "north" | "east" | "south" | "west"; offset: number },
        path: Array<string | number>,
      ) => {
        const limit = slot.side === "north" || slot.side === "south"
          ? room.width
          : room.height;
        if (slot.offset >= limit) {
          context.addIssue({
            code: "custom",
            message: "A navigation door slot is outside the room wall.",
            path,
          });
        }
      };
      navigation.allowedDoorSlots?.forEach((slot, index) =>
        validateDoorSlot(slot, ["navigation", "allowedDoorSlots", index]),
      );
      navigation.doorThresholdExceptions?.forEach((slot, index) =>
        validateDoorSlot(slot, ["navigation", "doorThresholdExceptions", index]),
      );
      const validateAnchor = (
        point: { x: number; y: number } | null,
        path: Array<string | number>,
      ) => {
        if (!point) {
          return;
        }
        if (!inBounds(point)) {
          context.addIssue({
            code: "custom",
            message: "A navigation anchor is outside the room footprint.",
            path,
          });
        }
        if (blocked.has(key(point)) && !endpoints.has(key(point))) {
          context.addIssue({
            code: "custom",
            message: "A navigation anchor cannot occupy a blocked tile.",
            path,
          });
        }
      };
      validateAnchor(navigation.primaryAnchor, [
        "navigation",
        "primaryAnchor",
      ]);
      validateAnchor(navigation.staffAnchor, [
        "navigation",
        "staffAnchor",
      ]);
      validateAnchor(navigation.patientCareAnchor ?? null, [
        "navigation",
        "patientCareAnchor",
      ]);
      validateAnchor(navigation.clinicianCareAnchor ?? null, [
        "navigation",
        "clinicianCareAnchor",
      ]);
      validateAnchor(navigation.sharedStaffAnchor ?? null, [
        "navigation",
        "sharedStaffAnchor",
      ]);
      const careStationIds = new Set<string>();
      const careStationAnchors = new Set<string>();
      navigation.careStations?.forEach((station, index) => {
        validateAnchor(station.patientAnchor, ["navigation", "careStations", index, "patientAnchor"]);
        if (careStationIds.has(station.id)) {
          context.addIssue({ code: "custom", message: "Care-station ids must be unique.", path: ["navigation", "careStations", index, "id"] });
        }
        if (careStationAnchors.has(key(station.patientAnchor))) {
          context.addIssue({ code: "custom", message: "Care-station anchors must be unique.", path: ["navigation", "careStations", index, "patientAnchor"] });
        }
        careStationIds.add(station.id);
        careStationAnchors.add(key(station.patientAnchor));
      });
      const waitingKeys = new Set<string>();
      const companionSeatIds = new Set<string>();
      const companionSeatAnchors = new Set<string>();
      navigation.companionSeats?.forEach((seat, index) => {
        validateAnchor(seat.anchor, ["navigation", "companionSeats", index, "anchor"]);
        if (companionSeatIds.has(seat.id) || companionSeatAnchors.has(key(seat.anchor))) {
          context.addIssue({ code: "custom", message: "Companion seat ids and anchors must be unique.", path: ["navigation", "companionSeats", index] });
        }
        if (careStationAnchors.has(key(seat.anchor)) || navigation.waitingAnchors.some((point) => key(point) === key(seat.anchor))) {
          context.addIssue({ code: "custom", message: "Companion seats must be separate from patient contacts.", path: ["navigation", "companionSeats", index, "anchor"] });
        }
        companionSeatIds.add(seat.id);
        companionSeatAnchors.add(key(seat.anchor));
      });
      navigation.waitingAnchors.forEach((point, index) => {
        validateAnchor(point, [
          "navigation",
          "waitingAnchors",
          index,
        ]);
        const pointKey = key(point);
        if (waitingKeys.has(pointKey)) {
          context.addIssue({
            code: "custom",
            message: "Waiting navigation anchors must be unique.",
            path: ["navigation", "waitingAnchors", index],
          });
        }
        waitingKeys.add(pointKey);
      });
      navigation.standingWaitingAnchors?.forEach((point, index) => {
        validateAnchor(point, ["navigation", "standingWaitingAnchors", index]);
        if (!waitingKeys.has(key(point))) {
          context.addIssue({
            code: "custom",
            message: "Standing waiting anchors must also be listed as waiting anchors.",
            path: ["navigation", "standingWaitingAnchors", index],
          });
        }
      });
    }
  });

export const staffRoleDefinitionSchema = z
  .object({
    id: stableIdSchema,
    displayName: z.string().min(1).max(160),
    unlockFacilityLevel: z.number().int().min(1).max(5),
    hiringCost: z.number().int().nonnegative(),
    salaryPerExpenseInterval: z.number().int().nonnegative(),
    minimumSalaryPerExpenseInterval: z.number().int().nonnegative(),
    maximumSalaryPerExpenseInterval: z.number().int().nonnegative(),
    salaryAdjustmentStep: z.number().int().positive(),
    moralePerSalaryStep: z.number().int().positive(),
    baseMorale: z.number().int().min(0).max(100),
    maximumEmployees: z.number().int().positive(),
    maximumTrainingLevel: z.number().int().min(1).max(5),
    workloadLimitContribution: z.number().int().nonnegative(),
    requiredRoomDefinitionIds: z.array(stableIdSchema),
    /** At least one of these room types is required when nonempty. */
    requiredAnyRoomDefinitionIds: z.array(stableIdSchema).default([]),
    capabilityIds: z.array(stableIdSchema),
  })
  .strict()
  .superRefine((role, context) => {
    if (
      role.minimumSalaryPerExpenseInterval >
        role.salaryPerExpenseInterval ||
      role.salaryPerExpenseInterval > role.maximumSalaryPerExpenseInterval
    ) {
      context.addIssue({
        code: "custom",
        message:
          "The default salary must be between the role's minimum and maximum salary.",
        path: ["salaryPerExpenseInterval"],
      });
    }
  });

export const patientRewardTierSchema = z
  .object({
    id: stableIdSchema,
    completionRevenue: z.number().int().nonnegative(),
  })
  .strict();

export const facilityStageDefinitionSchema = z
  .object({
    level: facilityLevelSchema,
    displayName: z.string().min(1).max(160),
    minimumClinicalXp: z.number().int().nonnegative(),
    minimumCompletedEncounters: z.number().int().nonnegative(),
    satisfactionMustBeGreaterThan: z.number().int().min(0).max(99),
    /** Optional Level 5 goal seam; no earlier stage acquires a morale requirement. */
    minimumAverageStaffMorale: z.number().min(0).max(100).optional(),
    requiredRoomDefinitionIds: z.array(stableIdSchema),
    requiredStaffRoleIds: z.array(stableIdSchema),
    requiredCompletionWitnessIds: z.array(facilityCompletionWitnessIdSchema).max(2).optional(),
    nextFacilityLevel: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).nullable(),
  })
  .strict()
  .superRefine((stage, context) => {
    if (stage.minimumAverageStaffMorale !== undefined && stage.level !== 5) {
      context.addIssue({ code: "custom", message: "Average staff morale is a Level 5 goal.", path: ["minimumAverageStaffMorale"] });
    }
    const witnessIds = stage.requiredCompletionWitnessIds ?? [];
    if (new Set(witnessIds).size !== witnessIds.length || (witnessIds.length > 0 && stage.level !== 4)) {
      context.addIssue({ code: "custom", message: "Completion witnesses must be unique Level 4 requirements.", path: ["requiredCompletionWitnessIds"] });
    }
  });

export const initialRoomSchema = z
  .object({
    id: stableIdSchema,
    roomDefinitionId: stableIdSchema,
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
    orientation: roomOrientationSchema,
    doorSide: cardinalDirectionSchema.nullable(),
    upgradeLevel: z.number().int().min(1).max(5),
  })
  .strict();

const moralePointsSchema = z.number().min(0).max(100);
const basisPointsSchema = z.number().int().min(0).max(10_000);
const staffWelfareSchema = z.object({
  breaks: z.object({
    recoveryMorale: moralePointsSchema,
    healthyBasisPoints: basisPointsSchema,
    lowerMoraleBonusBasisPoints: basisPointsSchema,
    fatigueAfterMinutes: z.number().int().positive(),
    fatigueBonusBasisPoints: basisPointsSchema,
  }).strict().refine(
    ({ healthyBasisPoints, lowerMoraleBonusBasisPoints, fatigueBonusBasisPoints }) =>
      healthyBasisPoints + lowerMoraleBonusBasisPoints + fatigueBonusBasisPoints <= 10_000,
    { path: ["healthyBasisPoints"], message: "Combined staff break odds cannot exceed 100%." },
  ).prefault(STAFF_WELFARE_POLICY.breaks),
  pay: z.object({
    trainingPremiumPerTier: z.number().min(0).max(1),
    tenurePremiumPerDay: z.number().min(0).max(1),
    tenureGraceDays: z.number().int().nonnegative(),
    maximumTenurePremium: z.number().min(0).max(1),
    initialGraceDays: z.number().int().nonnegative(),
    reviewGraceDays: z.number().int().nonnegative(),
    reviewPenaltyPerDay: moralePointsSchema,
    maximumReviewPenalty: moralePointsSchema,
    deficitTargetPoints: moralePointsSchema,
    maximumStrainPoints: z.number().min(0).max(MAX_PAY_STRAIN_POINTS),
    baseStrainPerDay: moralePointsSchema,
    deficitStrainPerDay: moralePointsSchema,
    surplusCushion: z.number().nonnegative(),
    recoveryPerDay: moralePointsSchema,
  }).strict(),
  resignation: z.object({
    warningMorale: moralePointsSchema,
    recoveryMorale: moralePointsSchema,
    riskMorale: moralePointsSchema,
    criticalMorale: moralePointsSchema,
    noticeShifts: z.number().int().positive(),
    riskBasisPoints: basisPointsSchema,
    criticalBasisPoints: basisPointsSchema,
  }).strict()
    .refine(
      ({ criticalMorale, riskMorale, warningMorale, recoveryMorale }) =>
        criticalMorale < riskMorale && riskMorale <= warningMorale && warningMorale < recoveryMorale,
      { path: ["warningMorale"], message: "Staff resignation thresholds must be in increasing order." },
    )
    .refine(
      ({ riskBasisPoints, criticalBasisPoints }) => riskBasisPoints <= criticalBasisPoints,
      { path: ["criticalBasisPoints"], message: "Critical resignation odds must be at least the ordinary odds." },
    ),
}).strict().prefault(STAFF_WELFARE_POLICY);

export const prototypeBalanceReleaseSchema = z
  .object({
    id: stableIdSchema,
    schemaVersion: z.literal(1),
    publicationStatus: z.literal("prototype_unpublished"),
    staffWelfare: staffWelfareSchema,
    facility: z
      .object({
        gridWidth: z.number().int().positive(),
        gridHeight: z.number().int().positive(),
        hallwayRoomDefinitionId: stableIdSchema,
        protectedRoomDefinitionIds: z.array(stableIdSchema).min(1),
        roomResalePercent: z.number().int().min(0).max(99),
        staffMovementIntervalTicks: z.number().int().positive(),
        characterTravelTilesPerTick: z.number().int().positive(),
        startingCash: z.number().int().nonnegative(),
        startingSatisfaction: z.number().int().min(0).max(100),
        maximumPlayableLevel: z.union([z.literal(3), z.literal(4), z.literal(5)]),
        initialRooms: z.array(initialRoomSchema).min(1),
        roomDefinitions: z.array(roomDefinitionSchema).min(1),
        staffRoleDefinitions: z.array(staffRoleDefinitionSchema).min(1),
        stageDefinitions: z.array(facilityStageDefinitionSchema).min(4).max(6),
        tutorialRequiredRoomDefinitionId: stableIdSchema,
        tutorialMinimumOperatingBuffer: z.number().int().nonnegative(),
      })
      .strict(),
    workload: z
      .object({
        baseRoutineLimit: z.number().int().positive(),
        criticalReservedSlots: z.number().int().nonnegative(),
      })
      .strict(),
    clock: z
      .object({
        facilityHoursPerTick: z.literal(1),
        realMillisecondsPerFacilityHour: z.number().int().positive(),
        simulatedMinutesPerTick: z.literal(1),
        realMillisecondsPerFacilityMinuteAt1x: z
          .number()
          .int()
          .positive(),
        supportedSpeeds: z.tuple([
          z.literal(1),
          z.literal(2),
          z.literal(4),
        ]),
        dayStartHour: z.number().int().min(0).max(23),
        dayEndHour: z.number().int().min(1).max(24),
      })
      .strict()
      .superRefine((clock, context) => {
        if (clock.dayEndHour <= clock.dayStartHour) {
          context.addIssue({
            code: "custom",
            message: "The facility day must end after it starts.",
            path: ["dayEndHour"],
          });
        }
        if (clock.dayEndHour - clock.dayStartHour !== 10) {
          context.addIssue({
            code: "custom",
            message: "The prototype facility day must contain ten operating hours.",
            path: ["dayEndHour"],
          });
        }
      }),
    patientPatience: z
      .object({
        routineDurationTicks: z.number().int().positive(),
        warningAtRemainingTicks: z.array(z.number().int().nonnegative()).min(1),
        satisfactionPenaltyAtWarningTicks: z
          .array(z.number().int().nonnegative())
          .default([]),
        satisfactionPenaltyPerWarning: z
          .number()
          .int()
          .nonnegative()
          .max(20)
          .default(0),
        leftBeforeSeenSatisfactionPenalty: z.number().int().nonnegative().max(20),
      })
      .strict(),
    patientSatisfaction: z
      .object({
        startingValue: z.literal(100),
        idleGraceMinutes: z.number().int().nonnegative(),
        decayIntervalMinutes: z.number().int().positive(),
        decayPerInterval: z.number().int().positive().max(20),
        sidewalkDecayMultiplierPercent: z.number().int().min(100).max(400),
        warningThresholds: z
          .array(z.number().int().min(0).max(99))
          .min(1),
        walkoutThresholdMinimum: z.literal(0),
        walkoutThresholdMaximum: z.literal(59),
        correctCareRecovery: z.number().int().nonnegative().max(20),
        incorrectCarePenalty: z.number().int().nonnegative().max(20),
        cleanRoomThreshold: z.number().int().min(1).max(100),
        dirtyRoomThreshold: z.number().int().min(0).max(99),
        cleanRoomCompletionBonus: z.number().int().nonnegative().max(20),
        dirtyRoomCompletionPenalty: z.number().int().nonnegative().max(20),
        roomUpgradeBonusPerLevel: z.number().int().nonnegative().max(10),
        maximumRoomUpgradeBonus: z.number().int().nonnegative().max(20),
        happyStaffMoraleThreshold: z.number().int().min(0).max(100),
        unhappyStaffMoraleThreshold: z.number().int().min(0).max(100),
        happyStaffCompletionBonus: z.number().int().nonnegative().max(20),
        unhappyStaffCompletionPenalty: z.number().int().nonnegative().max(20),
        maximumAmenityCompletionBonus: z.number().int().nonnegative().max(20),
        roomCleanlinessLossPerEncounter: z.number().int().nonnegative().max(20),
        rollingWindowSize: z.number().int().positive().max(100),
        unstaffedCheckInDelayMinutes: z.number().int().positive().max(240),
        unstaffedCheckInSatisfactionPenalty: z
          .number()
          .int()
          .nonnegative()
          .max(20),
        facilityConditionPenalties: z
          .object({
            maximumTotal: z.number().int().nonnegative().max(50),
            visibleLitterPerItem: z.number().int().nonnegative().max(20),
            visibleLitterMaximum: z.number().int().nonnegative().max(50),
            dirtyCleanliness: z.number().int().nonnegative().max(20),
            emptyWaterCooler: z.number().int().nonnegative().max(20),
            missingWaitingRoom: z.number().int().nonnegative().max(20),
            missingExaminationRoom: z.number().int().nonnegative().max(20),
            missingBathroom: z.number().int().nonnegative().max(20),
            noReceptionist: z.number().int().nonnegative().max(20),
            lowStaffMorale: z.number().int().nonnegative().max(20),
            unavailableOnsiteXray: z.number().int().nonnegative().max(20),
          })
          .strict(),
      })
      .strict(),
    environment: z
      .object({
        litterSpawnMinimumMinutes: z.number().int().positive(),
        litterSpawnMaximumMinutes: z.number().int().positive(),
        maximumLitterItems: z.number().int().positive().max(12),
        litterCleanupRestore: z.number().int().positive().max(100),
        litterCleanupSatisfactionBonus: z.number().int().nonnegative().max(10),
        waterCoolerDrainIntervalMinutes: z.number().int().positive(),
        waterCoolerDrainPerInterval: z.number().int().positive().max(100),
        waterCoolerLowThreshold: z.number().int().min(0).max(99),
        waterCoolerEmptyReminderMinutes: z.number().int().positive(),
        waterRefillSatisfactionBonus: z.number().int().nonnegative().max(10),
        praiseMoraleBonus: z.number().int().positive().max(25),
        praiseCooldownMinutes: z.number().int().positive(),
        founderInteractionMinutes: z.number().int().positive().max(30),
        idleActionMinimumMinutes: z.number().int().positive(),
        idleActionMaximumMinutes: z.number().int().positive(),
        idleActionChancePercent: z.number().int().min(0).max(100),
        sidewalkPedestrianMinimumMinutes: z.number().int().positive(),
        sidewalkPedestrianMaximumMinutes: z.number().int().positive(),
        maximumSidewalkPedestrians: z.number().int().positive().max(4),
        glp1AutomationIntervalMinutes: z.number().int().positive(),
        glp1AutomationPayment: z.number().int().nonnegative(),
        glp1AutomationMaximumCapacity: z.number().int().positive().max(10),
        evsRoomCleanlinessThreshold: z.number().int().min(0).max(100),
        evsRoomCleanupMinutes: z.number().int().positive(),
        evsRoomCleanlinessRestore: z.number().int().positive().max(100),
        evsRoomCleanupCooldownMinutes: z.number().int().positive(),
        trainingRoutineWorkloadContribution: z.number().int().nonnegative().max(10),
        coffeeMoraleBonusPerDay: z.number().int().nonnegative().max(25),
        levelThreeSupport: z.object({
          breakDurationMinutes: z.number().int().positive(),
          breakMoraleGain: z.number().int().positive().max(25),
          breakCooldownMinutes: z.number().int().positive(),
          breakHighMoraleThreshold: z.number().int().positive().max(99),
          breakHighMoraleCooldownMultiplier: z.number().int().positive(),
          staffRoomMoraleBonusPerDay: z.number().int().nonnegative().max(25),
          staffRoomMoraleBonusPerUpgrade: z.number().int().nonnegative().max(5),
          maintenanceUseThreshold: z.number().int().positive(),
          maintenanceGraceMinutes: z.number().int().positive(),
          repairDurationMinutes: z.number().int().positive(),
          qiReviewDurationMinutes: z.number().int().positive(),
        }).strict(),
      })
      .strict()
      .superRefine((environment, context) => {
        if (
          environment.litterSpawnMaximumMinutes <
          environment.litterSpawnMinimumMinutes
        ) {
          context.addIssue({
            code: "custom",
            message: "The litter spawn range is inverted.",
            path: ["litterSpawnMaximumMinutes"],
          });
        }
        if (
          environment.idleActionMaximumMinutes <
          environment.idleActionMinimumMinutes
        ) {
          context.addIssue({
            code: "custom",
            message: "The idle-action interval range is inverted.",
            path: ["idleActionMaximumMinutes"],
          });
        }
        if (
          environment.sidewalkPedestrianMaximumMinutes <
          environment.sidewalkPedestrianMinimumMinutes
        ) {
          context.addIssue({
            code: "custom",
            message: "The sidewalk-pedestrian interval range is inverted.",
            path: ["sidewalkPedestrianMaximumMinutes"],
          });
        }
      }),
    arrivals: z
      .object({
        levelZeroRecoveryIntervalTicks: z.number().int().positive(),
        levelOneRoutineIntervalTicks: z.number().int().positive(),
        firstArrivalMinimumMinutes: z.number().int().positive(),
        firstArrivalMaximumMinutes: z.number().int().positive(),
        routineBaseIntervalMinutes: z.number().int().positive(),
        routineVariationMinutes: z.number().int().nonnegative(),
        levelOneRoutineCadence: z
          .object({
            baseIntervalMinutes: z.number().int().positive(),
            variationMinutes: z.number().int().nonnegative(),
          })
          .strict()
          .superRefine((cadence, context) => {
            if (cadence.variationMinutes >= cadence.baseIntervalMinutes) {
              context.addIssue({
                code: "custom",
                message: "Arrival variation must be smaller than the base interval.",
                path: ["variationMinutes"],
              });
            }
          })
          .optional(),
      })
      .strict()
      .superRefine((arrivals, context) => {
        if (
          arrivals.firstArrivalMaximumMinutes <
          arrivals.firstArrivalMinimumMinutes
        ) {
          context.addIssue({
            code: "custom",
            message: "The first-arrival range is inverted.",
            path: ["firstArrivalMaximumMinutes"],
          });
        }
        if (
          arrivals.routineVariationMinutes >=
          arrivals.routineBaseIntervalMinutes
        ) {
          context.addIssue({
            code: "custom",
            message:
              "Arrival variation must be smaller than the base interval.",
            path: ["routineVariationMinutes"],
          });
        }
      }),
    economy: z
      .object({
        expenseIntervalTicks: z.number().int().positive(),
        postingIntervalMinutes: z.literal(15),
      })
      .strict(),
    advertising: z
      .object({
        levels: z
          .array(
            z
              .object({
                level: z.number().int().nonnegative(),
                displayName: z.string().min(1).max(80),
                hourlyCost: z.number().int().nonnegative(),
                arrivalIntervalMultiplierPercent: z
                  .number()
                  .int()
                  .min(50)
                  .max(100),
              })
              .strict(),
          )
          .min(1),
      })
      .strict(),
    insolvency: z
      .object({
        moraleDecayPerPosting: z.number().int().positive().max(25),
        employeeQuittingThreshold: z.number().int().min(0).max(99),
      })
      .strict(),
    emergencyGlp1: z
      .object({
        lowCashAlertThreshold: z.number().int().positive(),
        dedicatedRoomDefinitionId: stableIdSchema,
        cooldownTicks: z.number().int().positive(),
        cooldownMinutes: z.number().int().positive(),
        payment: z.number().int().positive(),
        sarcasmStartsAtUse: z.number().int().positive(),
        sarcasmLines: z.array(z.string().min(1).max(240)).min(4),
      })
      .strict(),
    development: z
      .object({
        fastForwardTickCount: z.number().int().positive(),
        addMoneyAmount: z.number().int().positive(),
      })
      .strict(),
    learning: z
      .object({
        parameterSetId: stableIdSchema,
        requestedRetention: z.number().gt(0).lte(1),
        maximumIntervalDays: z.number().int().positive(),
        minimumAgainDelayMinutes: z.number().int().positive(),
        enableFuzz: z.literal(false),
      })
      .strict(),
    clinicalSettlement: z
      .object({
        patientRewardTiers: z.array(patientRewardTierSchema).min(1),
        maximumQualityRevenueBonus: z.number().int().nonnegative(),
        maximumIncorrectFinancialConsequence: z.number().int().nonnegative(),
        clinicalXpPerCorrectFirstAnswer: z.number().int().nonnegative(),
        clinicalXpPerIncorrectFirstAnswer: z.number().int().nonnegative(),
        firstTutorialCorrectDecisionXp: z.number().int().nonnegative(),
        levelZeroBasePayment: z.number().int().nonnegative(),
        levelZeroPerQuestionPayment: z.number().int().nonnegative(),
        levelZeroPerCorrectPayment: z.number().int().nonnegative(),
        levelOneBasePayment: z.number().int().nonnegative(),
        levelOnePerQuestionPayment: z.number().int().nonnegative(),
        levelOnePerCorrectPayment: z.number().int().nonnegative(),
        maximumCorrectSatisfactionBonus: z.number().int().nonnegative(),
        maximumIncorrectSatisfactionConsequence: z.number().int().nonnegative(),
        patientSatisfactionDeltaMinimum: z.number().int().min(-100).max(0),
        patientSatisfactionDeltaMaximum: z.number().int().min(0).max(100),
      })
      .strict(),
    services: z.array(serviceDefinitionSchema).min(1),
    answerChoiceTimingProfiles: z.array(answerChoiceTimingProfileSchema).min(1),
  })
  .strict()
  .superRefine((release, context) => {
    const roomDefinitions = new Map(
      release.facility.roomDefinitions.map((room) => [room.id, room]),
    );
    const staffRoles = new Map(
      release.facility.staffRoleDefinitions.map((role) => [role.id, role]),
    );
    if (!roomDefinitions.has(release.facility.tutorialRequiredRoomDefinitionId)) {
      context.addIssue({
        code: "custom",
        message: "The tutorial-required room definition does not exist.",
        path: ["facility", "tutorialRequiredRoomDefinitionId"],
      });
    }
    const hallwayDefinition = roomDefinitions.get(
      release.facility.hallwayRoomDefinitionId,
    );
    if (!hallwayDefinition || hallwayDefinition.kind !== "hallway") {
      context.addIssue({
        code: "custom",
        message: "The facility hallway definition is missing or is not a hallway.",
        path: ["facility", "hallwayRoomDefinitionId"],
      });
    }
    release.facility.protectedRoomDefinitionIds.forEach(
      (roomDefinitionId, index) => {
        if (!roomDefinitions.has(roomDefinitionId)) {
          context.addIssue({
            code: "custom",
            message: `Protected room definition does not exist: ${roomDefinitionId}`,
            path: ["facility", "protectedRoomDefinitionIds", index],
          });
        }
      },
    );

    const roomDefinitionIds = new Set<string>();
    release.facility.roomDefinitions.forEach((room, index) => {
      if (roomDefinitionIds.has(room.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate room definition ID: ${room.id}`,
          path: ["facility", "roomDefinitions", index, "id"],
        });
      }
      roomDefinitionIds.add(room.id);
    });

    const initialRoomIds = new Set<string>();
    release.facility.initialRooms.forEach((room, index) => {
      if (initialRoomIds.has(room.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate initial room ID: ${room.id}`,
          path: ["facility", "initialRooms", index, "id"],
        });
      }
      initialRoomIds.add(room.id);

      const definition = roomDefinitions.get(room.roomDefinitionId);
      if (!definition) {
        context.addIssue({
          code: "custom",
          message: `Unknown initial room definition: ${room.roomDefinitionId}`,
          path: ["facility", "initialRooms", index, "roomDefinitionId"],
        });
      } else if (
        room.x +
            (room.orientation === 90 || room.orientation === 270
              ? definition.height
              : definition.width) >
          release.facility.gridWidth ||
        room.y +
            (room.orientation === 90 || room.orientation === 270
              ? definition.width
              : definition.height) >
          release.facility.gridHeight
      ) {
        context.addIssue({
          code: "custom",
          message: `Initial room ${room.id} is outside the facility grid.`,
          path: ["facility", "initialRooms", index],
        });
      }
    });
    for (
      let leftIndex = 0;
      leftIndex < release.facility.initialRooms.length;
      leftIndex += 1
    ) {
      const left = release.facility.initialRooms[leftIndex]!;
      const leftDefinition = roomDefinitions.get(left.roomDefinitionId);
      if (!leftDefinition) {
        continue;
      }
      for (
        let rightIndex = leftIndex + 1;
        rightIndex < release.facility.initialRooms.length;
        rightIndex += 1
      ) {
        const right = release.facility.initialRooms[rightIndex]!;
        const rightDefinition = roomDefinitions.get(right.roomDefinitionId);
        const leftWidth =
          left.orientation === 90 || left.orientation === 270
            ? leftDefinition.height
            : leftDefinition.width;
        const leftHeight =
          left.orientation === 90 || left.orientation === 270
            ? leftDefinition.width
            : leftDefinition.height;
        const rightWidth =
          right.orientation === 90 || right.orientation === 270
            ? (rightDefinition?.height ?? 0)
            : (rightDefinition?.width ?? 0);
        const rightHeight =
          right.orientation === 90 || right.orientation === 270
            ? (rightDefinition?.width ?? 0)
            : (rightDefinition?.height ?? 0);
        if (
          rightDefinition &&
          left.x < right.x + rightWidth &&
          left.x + leftWidth > right.x &&
          left.y < right.y + rightHeight &&
          left.y + leftHeight > right.y
        ) {
          context.addIssue({
            code: "custom",
            message: `Initial rooms ${left.id} and ${right.id} overlap.`,
            path: ["facility", "initialRooms", rightIndex],
          });
        }
      }
    }

    release.facility.roomDefinitions.forEach((room, roomIndex) => {
      room.requiredRoomDefinitionIds.forEach((requiredId) => {
        if (!roomDefinitions.has(requiredId)) {
          context.addIssue({
            code: "custom",
            message: `Room ${room.id} requires missing room definition ${requiredId}.`,
            path: ["facility", "roomDefinitions", roomIndex, "requiredRoomDefinitionIds"],
          });
        }
      });
    });

    const staffRoleIds = new Set<string>();
    release.facility.staffRoleDefinitions.forEach((role, roleIndex) => {
      if (staffRoleIds.has(role.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate staff role ID: ${role.id}`,
          path: ["facility", "staffRoleDefinitions", roleIndex, "id"],
        });
      }
      staffRoleIds.add(role.id);
      role.requiredRoomDefinitionIds.forEach((requiredId) => {
        if (!roomDefinitions.has(requiredId)) {
          context.addIssue({
            code: "custom",
            message: `Staff role ${role.id} requires missing room definition ${requiredId}.`,
            path: [
              "facility",
              "staffRoleDefinitions",
              roleIndex,
              "requiredRoomDefinitionIds",
            ],
          });
        }
      });
      role.requiredAnyRoomDefinitionIds.forEach((requiredId) => {
        if (!roomDefinitions.has(requiredId)) {
          context.addIssue({
            code: "custom",
            message: `Staff role ${role.id} requires one missing room definition ${requiredId}.`,
            path: ["facility", "staffRoleDefinitions", roleIndex, "requiredAnyRoomDefinitionIds"],
          });
        }
      });
    });

    const stagesByLevel = new Map(
      release.facility.stageDefinitions.map((stage) => [stage.level, stage]),
    );
    if (stagesByLevel.size !== release.facility.stageDefinitions.length ||
        !stagesByLevel.has(release.facility.maximumPlayableLevel)) {
      context.addIssue({ code: "custom", message: "Facility stages must be unique and include the playable cap.", path: ["facility", "stageDefinitions"] });
    }
    if (
      !stagesByLevel.has(0) ||
      !stagesByLevel.has(1) ||
      !stagesByLevel.has(2)
    ) {
      context.addIssue({
        code: "custom",
        message: "Prototype progression must define Levels 0, 1, and 2.",
        path: ["facility", "stageDefinitions"],
      });
    }
    release.facility.stageDefinitions.forEach((stage, stageIndex) => {
      if (stage.nextFacilityLevel !== null && !stagesByLevel.has(stage.nextFacilityLevel)) {
        context.addIssue({ code: "custom", message: "A stage successor must have a stage definition.", path: ["facility", "stageDefinitions", stageIndex, "nextFacilityLevel"] });
      }
      stage.requiredRoomDefinitionIds.forEach((requiredId) => {
        if (!roomDefinitions.has(requiredId)) {
          context.addIssue({
            code: "custom",
            message: `Stage ${stage.level} requires missing room definition ${requiredId}.`,
            path: [
              "facility",
              "stageDefinitions",
              stageIndex,
              "requiredRoomDefinitionIds",
            ],
          });
        }
      });
      stage.requiredStaffRoleIds.forEach((requiredId) => {
        if (!staffRoles.has(requiredId)) {
          context.addIssue({
            code: "custom",
            message: `Stage ${stage.level} requires missing staff role ${requiredId}.`,
            path: [
              "facility",
              "stageDefinitions",
              stageIndex,
              "requiredStaffRoleIds",
            ],
          });
        }
      });
    });

    const warningThresholds = release.patientPatience.warningAtRemainingTicks;
    const uniqueWarnings = new Set(warningThresholds);
    if (uniqueWarnings.size !== warningThresholds.length) {
      context.addIssue({
        code: "custom",
        message: "Patience warning thresholds must be unique.",
        path: ["patientPatience", "warningAtRemainingTicks"],
      });
    }
    if (
      warningThresholds.some(
        (threshold) => threshold >= release.patientPatience.routineDurationTicks,
      )
    ) {
      context.addIssue({
        code: "custom",
        message: "Patience warnings must occur after a patient arrives.",
        path: ["patientPatience", "warningAtRemainingTicks"],
      });
    }
    if (!warningThresholds.includes(0)) {
      context.addIssue({
        code: "custom",
        message:
          "A zero-remaining-tick warning is required so the final warning is visible before departure.",
        path: ["patientPatience", "warningAtRemainingTicks"],
      });
    }
    const satisfactionPenaltyThresholds =
      release.patientPatience.satisfactionPenaltyAtWarningTicks;
    const uniquePenaltyThresholds = new Set(satisfactionPenaltyThresholds);
    if (uniquePenaltyThresholds.size !== satisfactionPenaltyThresholds.length) {
      context.addIssue({
        code: "custom",
        message: "Patience satisfaction-penalty thresholds must be unique.",
        path: ["patientPatience", "satisfactionPenaltyAtWarningTicks"],
      });
    }
    if (
      satisfactionPenaltyThresholds.some(
        (threshold) => !warningThresholds.includes(threshold),
      )
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Every patience satisfaction-penalty threshold must also be a warning threshold.",
        path: ["patientPatience", "satisfactionPenaltyAtWarningTicks"],
      });
    }

    if (
      release.clinicalSettlement.patientSatisfactionDeltaMinimum >
      release.clinicalSettlement.patientSatisfactionDeltaMaximum
    ) {
      context.addIssue({
        code: "custom",
        message: "The patient satisfaction delta bounds are inverted.",
        path: ["clinicalSettlement"],
      });
    }

    const serviceIds = new Set<string>();
    release.services.forEach((service, index) => {
      if (serviceIds.has(service.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate service definition ID: ${service.id}`,
          path: ["services", index, "id"],
        });
      }
      serviceIds.add(service.id);
      service.routes.forEach((route, routeIndex) => {
        if (
          route.patientTravel &&
          !roomDefinitions.has(route.patientTravel.originRoomDefinitionId)
        ) {
          context.addIssue({
            code: "custom",
            message: `Service route ${route.id} references a missing travel origin room.`,
            path: [
              "services",
              index,
              "routes",
              routeIndex,
              "patientTravel",
              "originRoomDefinitionId",
            ],
          });
        }
        if (
          route.patientTravel &&
          !roomDefinitions.has(
            route.patientTravel.destinationRoomDefinitionId,
          )
        ) {
          context.addIssue({
            code: "custom",
            message: `Service route ${route.id} references a missing travel destination room.`,
            path: [
              "services",
              index,
              "routes",
              routeIndex,
              "patientTravel",
              "destinationRoomDefinitionId",
            ],
          });
        }
      });
    });

    const timingProfileIds = new Set<string>();
    release.answerChoiceTimingProfiles.forEach((profile, index) => {
      if (timingProfileIds.has(profile.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate answer-choice timing profile ID: ${profile.id}`,
          path: ["answerChoiceTimingProfiles", index, "id"],
        });
      }
      timingProfileIds.add(profile.id);
      if (profile.serviceId !== null && !serviceIds.has(profile.serviceId)) {
        context.addIssue({
          code: "custom",
          message: `Answer-choice timing profile ${profile.id} references a missing service.`,
          path: ["answerChoiceTimingProfiles", index, "serviceId"],
        });
      }
    });

    const rewardTierIds = new Set<string>();
    release.clinicalSettlement.patientRewardTiers.forEach((tier, index) => {
      if (rewardTierIds.has(tier.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate patient reward tier ID: ${tier.id}`,
          path: ["clinicalSettlement", "patientRewardTiers", index, "id"],
        });
      }
      rewardTierIds.add(tier.id);
    });

    const tutorialRoom = roomDefinitions.get(
      release.facility.tutorialRequiredRoomDefinitionId,
    );
    if (tutorialRoom) {
      const minimumCompletionRevenue = Math.min(
        ...release.clinicalSettlement.patientRewardTiers.map(
          (tier) => tier.completionRevenue,
        ),
      );
      const worstCaseTutorialCash =
        release.facility.startingCash +
        minimumCompletionRevenue -
        release.clinicalSettlement.maximumIncorrectFinancialConsequence;
      const cashAfterConstruction =
        worstCaseTutorialCash - tutorialRoom.constructionCost;
      if (cashAfterConstruction < release.facility.tutorialMinimumOperatingBuffer) {
        context.addIssue({
          code: "custom",
          message:
            "Worst-case tutorial funding does not cover the required room and operating buffer.",
          path: ["facility", "tutorialMinimumOperatingBuffer"],
        });
      }
    }
  });

export type ServiceRouteDefinition = z.infer<typeof serviceRouteDefinitionSchema>;
export type FacilityLevel = z.infer<typeof facilityLevelSchema>;
export type PatientEligibility = z.infer<typeof patientEligibilitySchema>;
export type FacilityCompletionWitnessId = z.infer<typeof facilityCompletionWitnessIdSchema>;
export type ServiceDefinition = z.infer<typeof serviceDefinitionSchema>;
export type RoomDefinition = z.infer<typeof roomDefinitionSchema>;
export type StaffRoleDefinition = z.infer<typeof staffRoleDefinitionSchema>;
export type PatientRewardTier = z.infer<typeof patientRewardTierSchema>;
export type FacilityStageDefinition = z.infer<
  typeof facilityStageDefinitionSchema
>;
export type InitialRoom = z.infer<typeof initialRoomSchema>;
export type PrototypeBalanceRelease = z.infer<
  typeof prototypeBalanceReleaseSchema
>;

export function validatePrototypeBalanceRelease(
  candidate: unknown,
): PrototypeBalanceRelease {
  return prototypeBalanceReleaseSchema.parse(candidate);
}
