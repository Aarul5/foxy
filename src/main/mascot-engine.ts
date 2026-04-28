import {
  MascotConfig,
  MascotState,
  MascotEdge,
  MascotCondition,
} from "../shared/types";
import { audit } from "./audit-logger";

type MascotStateListener = (state: MascotState) => void;

class MascotEngine {
  private config: MascotConfig | null = null;
  private currentNodeId = "";
  private inputs: Record<string, boolean | number> = {};
  private activeEdgeId: string | null = null;
  private isPlaying = false;
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private nodeEntryTime = 0;
  private loopCount = 0;
  private listeners: MascotStateListener[] = [];
  /** After a non-loop transition, suppress loop edge evaluation until this time.
   *  This lets the transition video play before the loop video takes over. */
  private transitionLockUntil = 0;
  private currentModel: string | null = null;
  /** When true, tick() logs edge evaluation details */
  private diagnosticTick = false;

  loadConfig(config: MascotConfig): void {
    audit.mascot("loadConfig called", {
      name: config.name,
      initialNode: config.initialNode,
      nodeCount: config.nodes?.length,
      edgeCount: config.edges?.length,
      inputCount: config.inputs?.length,
      autoPlay: config.autoPlay,
    });
    this.config = config;
    this.currentNodeId = config.initialNode;
    this.activeEdgeId = null;
    this.nodeEntryTime = Date.now();
    this.loopCount = 0;
    this.transitionLockUntil = 0;

    // Initialize default input values
    this.inputs = {};
    if (config.inputs) {
      for (const input of config.inputs) {
        this.inputs[input.name] = input.default;
      }
    }

    // System inputs — both prefixes for Masko compatibility
    this.inputs["agent::isWorking"] = false;
    this.inputs["agent::isIdle"] = true;
    this.inputs["agent::isAlert"] = false;
    this.inputs["agent::isCompacting"] = false;
    this.inputs["agent::sessionCount"] = 0;
    this.inputs["claudeCode::isWorking"] = false;
    this.inputs["claudeCode::isIdle"] = true;
    this.inputs["claudeCode::isAlert"] = false;
    this.inputs["claudeCode::isCompacting"] = false;
    this.inputs["claudeCode::sessionCount"] = 0;

    if (config.autoPlay) {
      this.start();
    }

    this.emitState();
  }

  start(): void {
    if (this.tickInterval) return;
    this.isPlaying = true;
    // 50ms tick for faster hook response (was 100ms)
    this.tickInterval = setInterval(() => this.tick(), 50);
  }

  stop(): void {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    this.isPlaying = false;
    this.emitState();
  }

  setInput(name: string, value: boolean | number): void {
    this.inputs[name] = value;
  }

  setSystemInputs(state: {
    isWorking?: boolean;
    isIdle?: boolean;
    isAlert?: boolean;
    isCompacting?: boolean;
    sessionCount?: number;
  }): void {
    // Set both agent:: and claudeCode:: prefixes for Masko compatibility
    if (state.isWorking !== undefined) {
      this.inputs["agent::isWorking"] = state.isWorking;
      this.inputs["claudeCode::isWorking"] = state.isWorking;
    }
    if (state.isIdle !== undefined) {
      this.inputs["agent::isIdle"] = state.isIdle;
      this.inputs["claudeCode::isIdle"] = state.isIdle;
    }
    if (state.isAlert !== undefined) {
      this.inputs["agent::isAlert"] = state.isAlert;
      this.inputs["claudeCode::isAlert"] = state.isAlert;
    }
    if (state.isCompacting !== undefined) {
      this.inputs["agent::isCompacting"] = state.isCompacting;
      this.inputs["claudeCode::isCompacting"] = state.isCompacting;
    }
    if (state.sessionCount !== undefined) {
      this.inputs["agent::sessionCount"] = state.sessionCount;
      this.inputs["claudeCode::sessionCount"] = state.sessionCount;
    }
    // DIAGNOSTIC: log current engine state so we can trace stuck transitions
    const currentNode = this.config?.nodes.find(
      (n) => n.id === this.currentNodeId,
    );
    audit.mascot("setSystemInputs → before tick", {
      currentNode: currentNode?.name,
      currentNodeId: this.currentNodeId?.slice(0, 8),
      activeEdgeId: this.activeEdgeId?.slice(0, 8),
      agentIsWorking: this.inputs["agent::isWorking"],
      agentIsIdle: this.inputs["agent::isIdle"],
      agentIsAlert: this.inputs["agent::isAlert"],
      agentSessionCount: this.inputs["agent::sessionCount"],
      transitionLocked: Date.now() < this.transitionLockUntil,
      lockRemainingMs: Math.max(0, this.transitionLockUntil - Date.now()),
    });
    // Immediately evaluate transitions instead of waiting for next tick
    this.diagnosticTick = true;
    this.tick();
    this.diagnosticTick = false;
  }

  triggerEvent(eventName: string): void {
    // Set trigger input to true, will be auto-reset after tick evaluation
    this.inputs[`agent::${eventName}`] = true;
  }

  setClicked(): void {
    this.inputs["clicked"] = true;
  }

  setMouseOver(over: boolean): void {
    this.inputs["mouseOver"] = over;
  }

  setCurrentModel(model: string | null): void {
    if (this.currentModel === model) return;
    this.currentModel = model;
    this.emitState();
  }

  incrementLoopCount(): void {
    this.loopCount++;
    this.inputs["loopCount"] = this.loopCount;
    // Clear transition lock — the transition video has ended, so let loop edges activate
    this.transitionLockUntil = 0;
  }

  getState(): MascotState {
    const node = this.config?.nodes.find((n) => n.id === this.currentNodeId);
    const activeEdge = this.activeEdgeId
      ? this.config?.edges.find((e) => e.id === this.activeEdgeId)
      : null;
    // Merge edge.assets with edge.videos for Masko compatibility
    let edgeAssets = activeEdge?.assets || undefined;
    if (activeEdge?.videos) {
      edgeAssets = {
        ...edgeAssets,
        transparentVideoWebm:
          activeEdge.videos.webm || edgeAssets?.transparentVideoWebm,
        video: activeEdge.videos.hevc || edgeAssets?.video,
      };
    }

    // Node thumbnail as fallback image
    let nodeAssets = node?.assets || undefined;
    if (node?.transparentThumbnailUrl && !nodeAssets?.transparentImage) {
      nodeAssets = {
        ...nodeAssets,
        transparentImage: node.transparentThumbnailUrl,
      };
    }

    return {
      currentNodeId: this.currentNodeId,
      currentNodeName: node?.name || "",
      inputs: { ...this.inputs },
      activeEdgeId: this.activeEdgeId,
      isPlaying: this.isPlaying,
      nodeAssets,
      edgeAssets,
      currentModel: this.currentModel || undefined,
    };
  }

  getConfig(): MascotConfig | null {
    return this.config;
  }

  onChange(fn: MascotStateListener): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private tick(): void {
    if (!this.config) return;

    // Update node-local time input
    this.inputs["nodeTime"] = (Date.now() - this.nodeEntryTime) / 1000;

    // Evaluate edges: any-state edges first (sorted by priority), then node-specific
    const anyStateEdges = this.config.edges
      .filter((e) => e.source === "*")
      .sort((a, b) => (b.priority || 0) - (a.priority || 0));

    const nodeEdges = this.config.edges
      .filter((e) => e.source === this.currentNodeId)
      .sort((a, b) => (b.priority || 0) - (a.priority || 0));

    // Any-state edges take precedence (non-loop transitions first)
    let matchedEdge: MascotEdge | null = null;

    // First: check non-loop transitions (state changes)
    for (const edge of [...anyStateEdges, ...nodeEdges]) {
      if (!edge.isLoop) {
        const result = this.evaluateConditions(edge.conditions, false);
        if (this.diagnosticTick) {
          const targetNode = this.config?.nodes.find(
            (n) => n.id === edge.target,
          );
          audit.mascot("DIAG edge eval (non-loop)", {
            edgeId: edge.id.slice(0, 8),
            source: edge.source === "*" ? "*" : edge.source.slice(0, 8),
            target: targetNode?.name || edge.target.slice(0, 8),
            conditions: edge.conditions.map((c) => ({
              input: c.input,
              op: c.op,
              expected: c.value,
              actual: this.inputs[c.input],
            })),
            matched: result,
          });
        }
        if (result) {
          matchedEdge = edge;
          break;
        }
      }
    }

    // Then: check loop edges — BUT only if not in a transition cooldown.
    // After a non-loop transition, the transition video needs time to play before
    // the loop video replaces it. Without this, the loop edge fires within ~4ms
    // of the transition, aborting the transition video and causing visible flicker.
    const inTransitionLock = Date.now() < this.transitionLockUntil;
    if (!matchedEdge && !inTransitionLock) {
      for (const edge of nodeEdges) {
        if (edge.isLoop && this.evaluateConditions(edge.conditions, true)) {
          matchedEdge = edge;
          break;
        }
      }
    }

    if (this.diagnosticTick && !matchedEdge) {
      audit.mascot("DIAG tick result: NO transition matched", {
        currentNode: this.config?.nodes.find((n) => n.id === this.currentNodeId)
          ?.name,
        inTransitionLock,
        nonLoopEdgesChecked: [...anyStateEdges, ...nodeEdges].filter(
          (e) => !e.isLoop,
        ).length,
        loopEdgesChecked: inTransitionLock
          ? 0
          : nodeEdges.filter((e) => e.isLoop).length,
      });
    }

    if (matchedEdge && matchedEdge.id !== this.activeEdgeId) {
      const prevNodeId = this.currentNodeId;
      const prevEdgeId = this.activeEdgeId;
      this.activeEdgeId = matchedEdge.id;

      if (!matchedEdge.isLoop) {
        // Transition to new node
        this.currentNodeId = matchedEdge.target;
        this.nodeEntryTime = Date.now();
        this.loopCount = 0;
        // Reset node-local inputs
        this.inputs["clicked"] = false;
        this.inputs["mouseOver"] = false;
        this.inputs["loopCount"] = 0;
        this.inputs["nodeTime"] = 0;

        // Lock out loop edges for the transition video duration.
        // Use the edge's duration (seconds), capped at 5s, minimum 0.5s.
        const transitionDuration = matchedEdge.duration
          ? Math.min(Math.max(matchedEdge.duration, 0.5), 5)
          : 2;
        this.transitionLockUntil = Date.now() + transitionDuration * 1000;

        const targetNode = this.config?.nodes.find(
          (n) => n.id === matchedEdge.target,
        );
        audit.mascot("STATE TRANSITION", {
          from: prevNodeId,
          to: matchedEdge.target,
          toName: targetNode?.name,
          edgeId: matchedEdge.id,
          isLoop: false,
          hasEdgeVideo: !!(
            matchedEdge.videos?.webm || matchedEdge.assets?.transparentVideoWebm
          ),
          transitionLockMs: transitionDuration * 1000,
        });
      } else {
        audit.mascot("LOOP EDGE activated", {
          nodeId: this.currentNodeId,
          edgeId: matchedEdge.id,
          prevEdgeId,
        });
      }

      this.emitState();
    }

    // Auto-reset trigger inputs
    this.resetTriggers();
  }

  private evaluateConditions(
    conditions: MascotCondition[],
    isLoop: boolean,
  ): boolean {
    // Loop edges with no conditions = always match (default idle animation)
    if (conditions.length === 0) return isLoop;

    // AND logic: all conditions must be true
    return conditions.every((cond) => {
      const actual = this.inputs[cond.input];
      if (actual === undefined) return false;

      switch (cond.op) {
        case "==":
          return actual === cond.value;
        case "!=":
          return actual !== cond.value;
        case ">":
          return (actual as number) > (cond.value as number);
        case "<":
          return (actual as number) < (cond.value as number);
        case ">=":
          return (actual as number) >= (cond.value as number);
        case "<=":
          return (actual as number) <= (cond.value as number);
        default:
          return actual === cond.value;
      }
    });
  }

  private resetTriggers(): void {
    if (!this.config) return;
    if (this.config.inputs) {
      for (const input of this.config.inputs) {
        if (input.type === "trigger") {
          this.inputs[input.name] = false;
        }
      }
    }
    // Reset event triggers
    for (const key of Object.keys(this.inputs)) {
      if (
        key.startsWith("agent::") &&
        key !== "agent::isWorking" &&
        key !== "agent::isIdle" &&
        key !== "agent::isAlert" &&
        key !== "agent::isCompacting" &&
        key !== "agent::sessionCount"
      ) {
        // Only reset if it's a known event trigger (not a persistent system input)
        if (
          typeof this.inputs[key] === "boolean" &&
          this.inputs[key] === true
        ) {
          // Check if it's an event name (not a persistent state)
          const eventNames = [
            "PreToolUse",
            "PostToolUse",
            "PostToolUseFailure",
            "SessionStart",
            "SessionEnd",
            "Notification",
            "SubagentStart",
            "SubagentStop",
            "TaskCompleted",
            "Stop",
          ];
          if (eventNames.some((e) => key === `agent::${e}`)) {
            this.inputs[key] = false;
          }
        }
      }
    }
    // Reset clicked after one tick
    if (this.inputs["clicked"] === true) {
      this.inputs["clicked"] = false;
    }
  }

  private emitState(): void {
    const state = this.getState();
    this.listeners.forEach((fn) => fn(state));
  }
}

export const mascotEngine = new MascotEngine();
