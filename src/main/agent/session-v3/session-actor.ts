import { createHash } from "crypto";
import {
  validateSessionCommand,
  type SessionCommand,
} from "./commands";
import {
  decideSessionCommand,
  type SessionDecision,
  type SessionEffectProposal,
} from "./decider";
import {
  type NewEffectIntent,
  type SessionEventStore,
  type StoredEffect,
} from "./event-store";
import {
  EffectSupervisor,
  hashSessionEffectProposal,
} from "./effect-supervisor";
import {
  SESSION_EVENT_SCHEMA_VERSION,
  canonicalSessionJson,
  materializeNewSessionEvent,
  type NewSessionEvent,
  type StoredSessionEvent,
} from "./events";
import {
  projectSessionEvent,
  replaySessionEvents,
} from "./projector";
import {
  initialSessionProjection,
  COMPATIBLE_SESSION_PROJECTOR_VERSIONS,
  SESSION_PROJECTOR_VERSION,
  type SessionProjection,
} from "./state";

export interface SessionActorOptions {
  sessionId: string;
  policyVersion: string;
  policySnapshotId?: string;
  store: SessionEventStore;
  effects: EffectSupervisor;
  effectMode?: "enabled" | "disabled";
  now?: () => number;
  effectDeadlineMs?: (kind: SessionEffectProposal["kind"]) => number;
  publish?: (
    event: StoredSessionEvent,
    state: SessionProjection,
  ) => void | Promise<void>;
  onObserverError?: (eventId: string, error: unknown) => void;
  onEffectError?: (effectId: string, error: unknown) => void;
}

export interface SessionActorDispatchResult {
  accepted: boolean;
  reason?: string;
  deduplicated: boolean;
  events: StoredSessionEvent[];
  effects: StoredEffect[];
  state: SessionProjection;
}

interface CachedCommand {
  commandHash: string;
  result: Promise<SessionActorDispatchResult>;
}

export class SessionActor {
  private state: SessionProjection;
  private mailbox: Promise<void> = Promise.resolve();
  private publicationChain: Promise<void> = Promise.resolve();
  private readonly commandCache = new Map<string, CachedCommand>();
  private readonly now: () => number;
  private disposed = false;

  private constructor(
    private readonly options: SessionActorOptions,
    state: SessionProjection,
  ) {
    this.state = state;
    this.now = options.now ?? Date.now;
  }

  static async create(options: SessionActorOptions): Promise<SessionActor> {
    await options.store.createSession({
      id: options.sessionId,
      policySnapshotId: options.policySnapshotId,
      projectorVersion: SESSION_PROJECTOR_VERSION,
      createdAt: (options.now ?? Date.now)(),
    });
    return new SessionActor(
      options,
      initialSessionProjection(options.sessionId),
    );
  }

  static async recover(options: SessionActorOptions): Promise<SessionActor> {
    const session = await options.store.getSession(options.sessionId);
    if (!session) throw new Error(`Unknown V3 session: ${options.sessionId}`);
    if (session.schemaVersion !== SESSION_EVENT_SCHEMA_VERSION) {
      throw new Error("Unsupported recovered V3 session schema");
    }
    if (
      !COMPATIBLE_SESSION_PROJECTOR_VERSIONS.has(
        session.projectorVersion,
      )
    ) {
      throw new Error("Unsupported recovered V3 projector version");
    }
    const events = await readAllEvents(options.store, options.sessionId);
    const state = replaySessionEvents(options.sessionId, events);
    if (state.lastOffset !== session.lastOffset) {
      throw new Error("Recovered V3 session offset diverged from event log");
    }
    if (session.projectorVersion !== SESSION_PROJECTOR_VERSION) {
      await options.store.upgradeProjectorVersion(
        options.sessionId,
        session.projectorVersion,
        SESSION_PROJECTOR_VERSION,
        Math.max((options.now ?? Date.now)(), session.updatedAt),
      );
    }
    await options.effects.recoverNonterminal(options.sessionId);
    return new SessionActor(options, state);
  }

  getSnapshot(): SessionProjection {
    return this.state;
  }

  dispatch(command: SessionCommand): Promise<SessionActorDispatchResult> {
    if (this.disposed) {
      return Promise.reject(new Error("V3 session actor is disposed"));
    }
    validateSessionCommand(command);
    const commandHash = hashLogicalCommand(command);
    const cached = this.commandCache.get(command.commandId);
    if (cached) {
      if (cached.commandHash !== commandHash) {
        return Promise.resolve(this.rejected("command_id_conflict"));
      }
      return cached.result.then((result) => ({
        ...result,
        deduplicated:
          result.accepted && result.events.length > 0
            ? true
            : result.deduplicated,
        state: this.state,
      }));
    }

    const result = this.enqueue(() => this.handle(command, commandHash));
    this.commandCache.set(command.commandId, { commandHash, result });
    void result.then(
      (resolved) => {
        if (!resolved.accepted || resolved.events.length === 0) {
          const current = this.commandCache.get(command.commandId);
          if (current?.result === result) {
            this.commandCache.delete(command.commandId);
          }
        }
      },
      () => {
        const current = this.commandCache.get(command.commandId);
        if (current?.result === result) {
          this.commandCache.delete(command.commandId);
        }
      },
    );
    while (this.commandCache.size > 1_024) {
      const oldest = this.commandCache.keys().next().value as
        | string
        | undefined;
      if (!oldest) break;
      this.commandCache.delete(oldest);
    }
    return result;
  }

  async drain(): Promise<void> {
    await this.mailbox;
    await this.publicationChain;
    await this.options.effects.drain();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.mailbox;
    await this.publicationChain;
    await this.options.effects.cancelSession(
      this.options.sessionId,
      "actor_disposed",
    );
    await this.options.effects.drain();
  }

  private enqueue(
    operation: () => Promise<SessionActorDispatchResult>,
  ): Promise<SessionActorDispatchResult> {
    const result = this.mailbox.then(operation);
    this.mailbox = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async handle(
    command: SessionCommand,
    commandHash: string,
  ): Promise<SessionActorDispatchResult> {
    if (command.sessionId !== this.options.sessionId) {
      return this.rejected("session_mismatch");
    }
    if (command.policyVersion !== this.options.policyVersion) {
      return this.rejected("policy_version_mismatch");
    }

    const prior = await this.options.store.readByCausation(
      this.options.sessionId,
      command.commandId,
    );
    if (prior.length > 0) {
      const matches = prior.every(
        (event, index) =>
          event.idempotencyKey === eventIdempotencyKey(commandHash, index),
      );
      if (!matches) return this.rejected("command_id_conflict");
      if (prior[prior.length - 1].sessionOffset > this.state.lastOffset) {
        throw new Error("V3 actor projection is behind a deduplicated command");
      }
      return {
        accepted: true,
        deduplicated: true,
        events: prior,
        effects: [],
        state: this.state,
      };
    }

    const decision = decideSessionCommand(this.state, command);
    if (!decision.accepted) {
      return this.rejected(decision.reason ?? "command_rejected");
    }
    if (decision.events.length === 0) {
      if (decision.effects.length > 0) {
        throw new Error("V3 effects cannot exist without a canonical event");
      }
      return {
        accepted: true,
        deduplicated: false,
        events: [],
        effects: [],
        state: this.state,
      };
    }

    const newEvents = decision.events.map((proposal, index) =>
      this.materialize(command, commandHash, proposal, index),
    );
    const projections: SessionProjection[] = [];
    let prospective = this.state;
    newEvents.forEach((event, index) => {
      prospective = projectSessionEvent(prospective, {
        ...event,
        sessionOffset: this.state.lastOffset + index + 1,
      });
      projections.push(prospective);
    });
    const effectsEnabled = this.options.effectMode !== "disabled";
    const effectIntents = effectsEnabled
      ? decision.effects.map((effect, index) =>
          this.effectIntent(command, commandHash, effect, index),
        )
      : [];
    const appended = await this.options.store.append(
      this.options.sessionId,
      this.state.lastOffset,
      newEvents,
      effectIntents,
    );
    if (
      appended.events.length !== newEvents.length ||
      appended.effects.length !== effectIntents.length
    ) {
      throw new Error("V3 append result does not match actor decision");
    }

    let committed = this.state;
    const committedProjections: SessionProjection[] = [];
    for (const event of appended.events) {
      committed = projectSessionEvent(committed, event);
      committedProjections.push(committed);
    }
    if (JSON.stringify(committed) !== JSON.stringify(prospective)) {
      throw new Error("V3 prospective and committed projections diverged");
    }
    this.state = committed;
    this.enqueuePublication(appended.events, committedProjections);
    if (effectsEnabled) {
      await this.launchEffects(decision, appended.effects);
    }

    return {
      accepted: true,
      deduplicated: appended.deduplicated,
      events: appended.events,
      effects: appended.effects,
      state: this.state,
    };
  }

  private materialize(
    command: SessionCommand,
    commandHash: string,
    proposal: SessionDecision["events"][number],
    index: number,
  ): NewSessionEvent {
    return materializeNewSessionEvent({
      eventId: deterministicId(
        "evt",
        this.options.sessionId,
        commandHash,
        String(index),
      ),
      sessionId: this.options.sessionId,
      idempotencyKey: eventIdempotencyKey(commandHash, index),
      traceId: command.traceId,
      policyVersion: command.policyVersion,
      monotonicMs: command.monotonicMs,
      occurredAt: command.occurredAt,
      proposal,
    });
  }

  private effectIntent(
    command: SessionCommand,
    commandHash: string,
    effect: SessionEffectProposal,
    index: number,
  ): NewEffectIntent {
    const deadlineMs =
      this.options.effectDeadlineMs?.(effect.kind) ??
      defaultEffectDeadlineMs(effect.kind);
    const generationId =
      "generationId" in effect ? effect.generationId : undefined;
    const turnId = "turnId" in effect ? effect.turnId : undefined;
    return {
      effectId: deterministicId(
        "fx",
        this.options.sessionId,
        commandHash,
        String(index),
      ),
      kind: effect.kind,
      inputHash: hashSessionEffectProposal(effect),
      deadlineAt: Math.max(this.now(), command.occurredAt) + deadlineMs,
      ...(turnId ? { turnId } : {}),
      ...(generationId !== undefined ? { generationId } : {}),
    };
  }

  private async launchEffects(
    decision: SessionDecision,
    effects: StoredEffect[],
  ): Promise<void> {
    for (let index = 0; index < decision.effects.length; index += 1) {
      const input = decision.effects[index];
      const effect = effects[index];
      if (input.kind === "generation.abort") {
        await this.options.effects.cancelGeneration(
          input.generationId,
          input.reason,
        );
      }
      try {
        const launch = this.options.effects.launch(effect, input, {
          currentGenerationId: () => this.state.generation.currentId,
        });
        if (input.kind === "speaker.flush") {
          await launch.started;
        }
      } catch (error) {
        this.options.onEffectError?.(effect.effectId, error);
      }
    }
  }

  private enqueuePublication(
    events: StoredSessionEvent[],
    projections: SessionProjection[],
  ): void {
    if (!this.options.publish) return;
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      const projection = projections[index];
      this.publicationChain = this.publicationChain
        .then(() => this.options.publish?.(event, projection))
        .then(
          () => undefined,
          (error) => {
            this.options.onObserverError?.(event.eventId, error);
          },
        );
    }
  }

  private rejected(reason: string): SessionActorDispatchResult {
    return {
      accepted: false,
      reason,
      deduplicated: false,
      events: [],
      effects: [],
      state: this.state,
    };
  }
}

function hashLogicalCommand(command: SessionCommand): string {
  const logical = {
    sessionId: command.sessionId,
    commandId: command.commandId,
    policyVersion: command.policyVersion,
    actor: command.actor,
    kind: command.kind,
    payload: command.payload,
    ...(command.observedGenerationId !== undefined
      ? { observedGenerationId: command.observedGenerationId }
      : {}),
  };
  return createHash("sha256")
    .update(canonicalSessionJson(logical), "utf8")
    .digest("hex");
}

function eventIdempotencyKey(commandHash: string, index: number): string {
  return `cmd-${commandHash.slice(0, 40)}:${index}`;
}

function deterministicId(
  prefix: string,
  ...parts: string[]
): string {
  const digest = createHash("sha256")
    .update(parts.join("\u001f"), "utf8")
    .digest("hex")
    .slice(0, 40);
  return `${prefix}-${digest}`;
}

function defaultEffectDeadlineMs(
  kind: SessionEffectProposal["kind"],
): number {
  if (kind === "provider.model.start") return 120_000;
  if (kind === "provider.asr.start") return 90_000;
  if (kind === "provider.tts.start") return 60_000;
  if (kind === "device.start_capture" || kind === "device.stop_capture") {
    return 5_000;
  }
  return 2_000;
}

async function readAllEvents(
  store: SessionEventStore,
  sessionId: string,
): Promise<StoredSessionEvent[]> {
  const events: StoredSessionEvent[] = [];
  let afterOffset = 0;
  for (;;) {
    const page: StoredSessionEvent[] = [];
    for await (const event of store.read(sessionId, afterOffset, 1_000)) {
      page.push(event);
    }
    if (page.length === 0) return events;
    events.push(...page);
    afterOffset = page[page.length - 1].sessionOffset;
    if (page.length < 1_000) return events;
  }
}
