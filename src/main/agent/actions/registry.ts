import type {
  ActionDescriptor,
  ActionPolicySnapshot,
  ActionRiskClass,
} from "./contracts";
import { assertExactActionSchema } from "./schema";

export interface ActionManifestEntry {
  id: string;
  version: string;
  inputSchema: ActionDescriptor["inputSchema"];
  risk: ActionRiskClass;
  sideEffect: ActionDescriptor["sideEffect"];
  requiredCapabilities: readonly string[];
  timeoutMs: number;
}

const ACTION_ID = /^[a-z][a-z0-9_.-]{1,95}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CAPABILITY = /^[a-z][a-z0-9_.:-]{1,95}$/;

/**
 * Registration is explicit and versioned. Merely importing this module
 * registers nothing; production action surfaces remain empty/default-off until
 * composition code deliberately supplies descriptors.
 */
export class ActionRegistry {
  private readonly byKey = new Map<string, ActionDescriptor>();

  register(descriptor: ActionDescriptor): void {
    validateDescriptor(descriptor);
    const key = descriptorKey(descriptor.id, descriptor.version);
    if (this.byKey.has(key)) {
      throw new Error(`Duplicate action descriptor ${key}`);
    }
    this.byKey.set(
      key,
      Object.freeze({
        ...descriptor,
        inputSchema: deepFreezeClone(descriptor.inputSchema),
        resultSchema: deepFreezeClone(descriptor.resultSchema),
        requiredCapabilities: Object.freeze([
          ...descriptor.requiredCapabilities,
        ]),
      }),
    );
  }

  get(
    id: string,
    version: string,
  ): ActionDescriptor | undefined {
    return this.byKey.get(descriptorKey(id, version));
  }

  manifest(
    policy: ActionPolicySnapshot,
  ): ActionManifestEntry[] {
    validatePolicyIdentity(policy);
    const prohibited = new Set(policy.prohibitedActionIds);
    const capabilities = new Set(policy.capabilities);
    return [...this.byKey.values()]
      .filter(
        (descriptor) =>
          policy.enabledActions[descriptor.id] ===
            descriptor.version &&
          !prohibited.has(descriptor.id) &&
          descriptor.risk !== "prohibited" &&
          descriptor.requiredCapabilities.every((capability) =>
            capabilities.has(capability),
          ),
      )
      .map((descriptor) => ({
        id: descriptor.id,
        version: descriptor.version,
        inputSchema: descriptor.inputSchema,
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        requiredCapabilities: [
          ...descriptor.requiredCapabilities,
        ],
        timeoutMs: descriptor.timeoutMs,
      }))
      .sort(
        (left, right) =>
          left.id.localeCompare(right.id) ||
          left.version.localeCompare(right.version),
      );
  }

  size(): number {
    return this.byKey.size;
  }
}

function validateDescriptor(descriptor: ActionDescriptor): void {
  if (
    !descriptor ||
    !ACTION_ID.test(descriptor.id) ||
    !VERSION.test(descriptor.version) ||
    ![
      "local_read",
      "private_read",
      "reversible_write",
      "high_impact",
      "prohibited",
    ].includes(descriptor.risk) ||
    !["none", "reversible", "irreversible"].includes(
      descriptor.sideEffect,
    ) ||
    !Array.isArray(descriptor.requiredCapabilities) ||
    descriptor.requiredCapabilities.length > 32 ||
    descriptor.requiredCapabilities.some(
      (capability) => !CAPABILITY.test(capability),
    ) ||
    new Set(descriptor.requiredCapabilities).size !==
      descriptor.requiredCapabilities.length ||
    !Number.isSafeInteger(descriptor.timeoutMs) ||
    descriptor.timeoutMs < 100 ||
    descriptor.timeoutMs > 300_000 ||
    !["before_commit", "cooperative", "none"].includes(
      descriptor.cancellation,
    ) ||
    !["required", "supported", "none"].includes(
      descriptor.idempotency,
    ) ||
    typeof descriptor.resolve !== "function" ||
    typeof descriptor.preview !== "function" ||
    typeof descriptor.execute !== "function" ||
    typeof descriptor.verify !== "function" ||
    (descriptor.reconcile !== undefined &&
      typeof descriptor.reconcile !== "function") ||
    (descriptor.compensate !== undefined &&
      typeof descriptor.compensate !== "function")
  ) {
    throw new Error("Invalid action descriptor");
  }
  if (
    descriptor.risk === "local_read" &&
    descriptor.sideEffect !== "none"
  ) {
    throw new Error("Local-read action cannot declare side effects");
  }
  if (
    descriptor.sideEffect !== "none" &&
    descriptor.idempotency === "none"
  ) {
    throw new Error(
      "Side-effecting action must support idempotency",
    );
  }
  if (
    descriptor.sideEffect === "reversible" &&
    typeof descriptor.compensate !== "function"
  ) {
    throw new Error(
      "Reversible action must provide a compensation operation",
    );
  }
  if (
    descriptor.sideEffect === "irreversible" &&
    descriptor.risk !== "high_impact" &&
    descriptor.risk !== "prohibited"
  ) {
    throw new Error(
      "Irreversible action must be high-impact or prohibited",
    );
  }
  assertExactActionSchema(descriptor.inputSchema, descriptor.id);
  assertExactActionSchema(
    descriptor.resultSchema,
    `${descriptor.id} result`,
  );
}

function descriptorKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function validatePolicyIdentity(
  policy: ActionPolicySnapshot,
): void {
  if (
    !policy ||
    typeof policy.snapshotId !== "string" ||
    typeof policy.policyVersion !== "string" ||
    typeof policy.principalId !== "string" ||
    typeof policy.sessionId !== "string"
  ) {
    throw new Error("Invalid action policy snapshot");
  }
}

function deepFreezeClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(value.map(deepFreezeClone)) as T;
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      output[key] = deepFreezeClone(child);
    }
    return Object.freeze(output) as T;
  }
  return value;
}
