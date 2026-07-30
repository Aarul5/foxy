export const V3_RELEASE_EVIDENCE_SCHEMA_VERSION =
  1 as const;

export const V3_RELEASE_EVIDENCE_KINDS = [
  "automated_regression",
  "clean_machine_package",
  "physical_device_matrix",
  "acoustic_corpus",
  "accessibility_matrix",
  "continuous_soak",
  "chaos_recovery",
  "privacy_adversarial",
  "action_adversarial",
  "rollback_drill",
  "continuous_canary",
  "actions_canary",
  "stable_release_cycle",
  "product_retirement_approval",
] as const;

export type VoiceV3ReleaseEvidenceKind =
  (typeof V3_RELEASE_EVIDENCE_KINDS)[number];

export interface VoiceV3ReleaseEvidence {
  schemaVersion:
    typeof V3_RELEASE_EVIDENCE_SCHEMA_VERSION;
  evidenceId: string;
  kind: VoiceV3ReleaseEvidenceKind;
  releaseId: string;
  outcome: "pass" | "fail";
  artifactHash: string;
  scopeHash: string;
  startedAt: number;
  completedAt: number;
  expiresAt?: number;
  measurements?: Readonly<Record<string, number>>;
}

export interface VoiceV3ReleaseReadiness {
  evaluatedAt: number;
  stage:
    | "blocked"
    | "canary_eligible"
    | "conversation_ga_eligible"
    | "full_ga_eligible"
    | "legacy_retirement_eligible";
  canaryEligible: boolean;
  conversationGaEligible: boolean;
  writeActionsEligible: boolean;
  legacyRetirementAllowed: boolean;
  stableReleaseCycles: number;
  missing: string[];
  failed: string[];
  stale: string[];
}

const CANARY_REQUIRED: readonly VoiceV3ReleaseEvidenceKind[] = [
  "automated_regression",
  "privacy_adversarial",
  "action_adversarial",
  "rollback_drill",
];

const CONVERSATION_GA_REQUIRED: readonly VoiceV3ReleaseEvidenceKind[] = [
  ...CANARY_REQUIRED,
  "clean_machine_package",
  "physical_device_matrix",
  "acoustic_corpus",
  "accessibility_matrix",
  "continuous_soak",
  "chaos_recovery",
  "continuous_canary",
];

const WRITE_GA_REQUIRED: readonly VoiceV3ReleaseEvidenceKind[] = [
  ...CONVERSATION_GA_REQUIRED,
  "actions_canary",
];

/**
 * Content-free release gate. Passing unit tests is intentionally insufficient
 * for GA or compatibility retirement: physical, privacy, accessibility,
 * soak, chaos, canary, stable-cycle, and explicit product evidence must all
 * be present and current.
 */
export function evaluateVoiceV3ReleaseReadiness(
  rawEvidence: readonly unknown[],
  now = Date.now(),
): VoiceV3ReleaseReadiness {
  if (
    !Array.isArray(rawEvidence) ||
    rawEvidence.length > 1_000 ||
    !Number.isSafeInteger(now) ||
    now < 0
  ) {
    throw new Error("Invalid V3 release evidence set");
  }
  const evidence = rawEvidence.map(
    parseVoiceV3ReleaseEvidence,
  );
  if (
    new Set(
      evidence.map((item) => item.evidenceId),
    ).size !== evidence.length
  ) {
    throw new Error(
      "Duplicate V3 release evidence identity",
    );
  }
  const latestByKind = new Map<
    VoiceV3ReleaseEvidenceKind,
    VoiceV3ReleaseEvidence
  >();
  for (const item of evidence) {
    if (item.kind === "stable_release_cycle") {
      continue;
    }
    const prior = latestByKind.get(item.kind);
    if (
      !prior ||
      item.completedAt > prior.completedAt ||
      (item.completedAt === prior.completedAt &&
        item.evidenceId.localeCompare(prior.evidenceId) >
          0)
    ) {
      latestByKind.set(item.kind, item);
    }
  }

  const missing = new Set<string>();
  const failed = new Set<string>();
  const stale = new Set<string>();
  const passes = (
    kinds: readonly VoiceV3ReleaseEvidenceKind[],
  ) => {
    let passed = true;
    for (const kind of kinds) {
      if (
        !evidencePasses(
        kind,
        latestByKind,
        now,
        missing,
        failed,
        stale,
        )
      ) {
        passed = false;
      }
    }
    return passed;
  };
  const stableReleaseCycles = countStableCycles(
    evidence,
    now,
    failed,
    stale,
  );
  if (stableReleaseCycles < 2) {
    missing.add(
      `stable_release_cycle:${2 - stableReleaseCycles}`,
    );
  }
  const canaryEvidencePasses = passes(
    CANARY_REQUIRED,
  );
  const conversationEvidencePasses = passes(
    CONVERSATION_GA_REQUIRED,
  );
  const writeEvidencePasses = passes(
    WRITE_GA_REQUIRED,
  );
  const canaryEligible = canaryEvidencePasses;
  const conversationGaEligible =
    canaryEligible &&
    conversationEvidencePasses &&
    stableReleaseCycles >= 2;
  const writeActionsEligible =
    conversationGaEligible &&
    writeEvidencePasses;
  const productApproval = evidencePasses(
    "product_retirement_approval",
    latestByKind,
    now,
    missing,
    failed,
    stale,
  );
  const legacyRetirementAllowed =
    writeActionsEligible &&
    stableReleaseCycles >= 2 &&
    productApproval;
  const stage = legacyRetirementAllowed
    ? "legacy_retirement_eligible"
    : writeActionsEligible
      ? "full_ga_eligible"
      : conversationGaEligible
        ? "conversation_ga_eligible"
        : canaryEligible
          ? "canary_eligible"
          : "blocked";
  return {
    evaluatedAt: now,
    stage,
    canaryEligible,
    conversationGaEligible,
    writeActionsEligible,
    legacyRetirementAllowed,
    stableReleaseCycles,
    missing: [...missing].sort(),
    failed: [...failed].sort(),
    stale: [...stale].sort(),
  };
}

export class VoiceV3ReleaseGuard {
  constructor(
    private readonly evidence: readonly unknown[],
    private readonly now: () => number = Date.now,
  ) {}

  snapshot(): VoiceV3ReleaseReadiness {
    return evaluateVoiceV3ReleaseReadiness(
      this.evidence,
      this.now(),
    );
  }

  assertContinuousCanaryAllowed(): void {
    if (!this.snapshot().canaryEligible) {
      throw new Error(
        "V3 continuous canary evidence is incomplete",
      );
    }
  }

  assertWriteActionsAllowed(): void {
    if (!this.snapshot().writeActionsEligible) {
      throw new Error(
        "V3 write-action release evidence is incomplete",
      );
    }
  }

  assertLegacyRetirementAllowed(): void {
    if (!this.snapshot().legacyRetirementAllowed) {
      throw new Error(
        "V3 legacy retirement evidence is incomplete",
      );
    }
  }
}

export function parseVoiceV3ReleaseEvidence(
  value: unknown,
): VoiceV3ReleaseEvidence {
  if (!value || typeof value !== "object") {
    throw new Error("Invalid V3 release evidence");
  }
  const input = value as Record<string, unknown>;
  const measurements = parseMeasurements(
    input.measurements,
  );
  if (
    input.schemaVersion !==
      V3_RELEASE_EVIDENCE_SCHEMA_VERSION ||
    !isId(input.evidenceId) ||
    !V3_RELEASE_EVIDENCE_KINDS.includes(
      input.kind as VoiceV3ReleaseEvidenceKind,
    ) ||
    !isId(input.releaseId) ||
    (input.outcome !== "pass" &&
      input.outcome !== "fail") ||
    !isHash(input.artifactHash) ||
    !isHash(input.scopeHash) ||
    !isEpoch(input.startedAt) ||
    !isEpoch(input.completedAt) ||
    input.completedAt < input.startedAt ||
    !(
      input.expiresAt === undefined ||
      (isEpoch(input.expiresAt) &&
        input.expiresAt >= input.completedAt)
    )
  ) {
    throw new Error("Invalid V3 release evidence");
  }
  const allowed = new Set([
    "schemaVersion",
    "evidenceId",
    "kind",
    "releaseId",
    "outcome",
    "artifactHash",
    "scopeHash",
    "startedAt",
    "completedAt",
    "expiresAt",
    "measurements",
  ]);
  if (
    Object.keys(input).some(
      (key) => !allowed.has(key),
    )
  ) {
    throw new Error(
      "V3 release evidence contains an unbounded field",
    );
  }
  return {
    schemaVersion:
      V3_RELEASE_EVIDENCE_SCHEMA_VERSION,
    evidenceId: input.evidenceId as string,
    kind: input.kind as VoiceV3ReleaseEvidenceKind,
    releaseId: input.releaseId as string,
    outcome: input.outcome as "pass" | "fail",
    artifactHash: input.artifactHash as string,
    scopeHash: input.scopeHash as string,
    startedAt: input.startedAt as number,
    completedAt: input.completedAt as number,
    ...(input.expiresAt !== undefined
      ? { expiresAt: input.expiresAt as number }
      : {}),
    ...(measurements
      ? { measurements }
      : {}),
  };
}

function evidencePasses(
  kind: VoiceV3ReleaseEvidenceKind,
  latest: ReadonlyMap<
    VoiceV3ReleaseEvidenceKind,
    VoiceV3ReleaseEvidence
  >,
  now: number,
  missing: Set<string>,
  failed: Set<string>,
  stale: Set<string>,
): boolean {
  const item = latest.get(kind);
  if (!item) {
    missing.add(kind);
    return false;
  }
  if (
    item.startedAt > now ||
    item.completedAt > now ||
    item.expiresAt !== undefined &&
    item.expiresAt < now
  ) {
    stale.add(kind);
    return false;
  }
  if (item.outcome !== "pass") {
    failed.add(kind);
    return false;
  }
  return true;
}

function countStableCycles(
  evidence: readonly VoiceV3ReleaseEvidence[],
  now: number,
  failed: Set<string>,
  stale: Set<string>,
): number {
  const latestByRelease = new Map<
    string,
    VoiceV3ReleaseEvidence
  >();
  for (const item of evidence) {
    if (item.kind !== "stable_release_cycle") continue;
    const prior = latestByRelease.get(item.releaseId);
    if (
      !prior ||
      item.completedAt > prior.completedAt ||
      (item.completedAt === prior.completedAt &&
        item.evidenceId.localeCompare(prior.evidenceId) >
          0)
    ) {
      latestByRelease.set(item.releaseId, item);
    }
  }
  let passed = 0;
  for (const item of latestByRelease.values()) {
    if (
      item.startedAt > now ||
      item.completedAt > now ||
      item.expiresAt !== undefined &&
      item.expiresAt < now
    ) {
      stale.add(
        `stable_release_cycle:${item.releaseId}`,
      );
    } else if (item.outcome === "fail") {
      failed.add(
        `stable_release_cycle:${item.releaseId}`,
      );
    } else {
      passed += 1;
    }
  }
  return passed;
}

function parseMeasurements(
  value: unknown,
): Readonly<Record<string, number>> | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new Error(
      "Invalid V3 release evidence measurements",
    );
  }
  const entries = Object.entries(
    value as Record<string, unknown>,
  );
  if (
    entries.length > 32 ||
    entries.some(
      ([key, measurement]) =>
        !/^[a-z][a-z0-9_.-]{0,63}$/.test(key) ||
        typeof measurement !== "number" ||
        !Number.isFinite(measurement),
    )
  ) {
    throw new Error(
      "Invalid V3 release evidence measurements",
    );
  }
  return Object.freeze(
    Object.fromEntries(
      entries.sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ) as Record<string, number>,
  );
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
      value,
    )
  );
}

function isHash(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{64}$/.test(value)
  );
}

function isEpoch(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}
