import { app, powerMonitor, ipcMain, session, shell, net } from "electron";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";

// Disable GPU acceleration — required for transparent windows + video on Windows.
// Without this, WebM videos with alpha render as invisible against the transparent window.
app.disableHardwareAcceleration();

import { audit } from "./audit-logger";

import { notchWindow } from "./notch-window";
import { createTray, destroyTray } from "./tray";
import {
  registerGlobalShortcuts,
  unregisterGlobalShortcuts,
} from "./global-shortcuts";
import { registerIpcHandlers } from "./ipc-handlers";
import { agentRuntime } from "./agent/runtime";
import {
  interactionBroker,
  NotificationChannel,
  FoxyInteractionChannel,
} from "./interaction";
import { sessionStore } from "./session-store";
import { settingsManager } from "./settings-manager";
import { hookHttpServer } from "./http-server";
import { hookManager } from "./hooks/hook-manager";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { HookEventType, TerminalStatus } from "../shared/types";
import { IPC } from "../shared/ipc-channels";
import { usageStore } from "./usage/usage-store";
import { createHash, randomUUID } from "crypto";
import { agentConnectorService } from "./agent/connector-service";
import { resolveVoiceData } from "./agent/voice/foxy-mcp/data-routes";
import { VoiceTurnTracker } from "./agent/voice/turn-context";
import { GenerationQuarantine } from "./agent/voice/orchestration/generation-quarantine";
import type { AuthorizedVoiceToolInvocation } from "./agent/voice/tools/types";
import { resolveWhisperWorkerPath } from "./agent/voice/whisper/worker-path";
import type {
  VoiceCaptureFramePayload,
  VoiceCaptureStreamCancelPayload,
  VoiceCaptureStreamEndPayload,
  VoicePlaybackEventPayload,
  VoiceFeatureFlags,
  VoiceTurnContext,
  VoiceBehaviorEventPayload,
  VoiceV3DeviceAck,
  VoiceV3DeviceCommand,
  VoiceV3AcousticEvidence,
  VoiceV3PlaybackAcknowledgement,
} from "../shared/voice-orchestration";
import { sanitizeVoiceBehaviorEvent } from "./agent/voice/observability/voice-behavior-audit";

const MODEL_DISPLAY: Record<string, string> = {
  opus: "Claude Opus 4.7",
  "opus[1m]": "Claude Opus 4.7",
  sonnet: "Claude Sonnet 4.6",
  haiku: "Claude Haiku 4.5",
};

function formatModelName(raw: string): string {
  const lower = raw.toLowerCase();
  if (MODEL_DISPLAY[lower]) return MODEL_DISPLAY[lower];
  const m = lower.match(/claude[- ](opus|sonnet|haiku)[- ](\d+)[- ]?(\d*)/);
  if (m) {
    const [, family, major, minor] = m;
    const ver = minor ? `${major}.${minor}` : major;
    return `Claude ${family.charAt(0).toUpperCase() + family.slice(1)} ${ver}`;
  }
  return raw;
}

// Per-session model tracking (module-scope so initHookSystem can access it)
const sessionModels = new Map<string, string>(); // hookSessionId → display name
let defaultModel: string | null = null;

// The Foxy-bubble interaction channel (assigned during startup). Module-scope so
// refreshAlertState() can read its active state.
let foxyInteractionChannel: FoxyInteractionChannel | null = null;

/**
 * Single source of truth for the alert state: the bubble is shown and the
 * mascot animates whenever there's a pending permission OR an active agent
 * interaction. Called by both the permission queue and the Foxy channel.
 */
function refreshAlertState(): void {
  const active =
    permissionManager.hasPending() ||
    (foxyInteractionChannel?.hasActive() ?? false);
  notchWindow.setBubbleVisible(active);
  if (active) {
    mascotEngine.setSystemInputs({ isAlert: true });
  } else {
    const hasWorking = sessionStore
      .getSessions()
      .some((s) => s.status === TerminalStatus.Working);
    mascotEngine.setSystemInputs({
      isAlert: false,
      isWorking: hasWorking,
      isIdle: !hasWorking,
    });
  }
}

function recomputeModel() {
  const all = new Set<string>();
  if (defaultModel) all.add(defaultModel);
  for (const m of sessionModels.values()) all.add(m);
  mascotEngine.setCurrentModel(all.size > 0 ? [...all].join(" · ") : null);
}

app.whenReady().then(async () => {
  // Initialize audit logger first
  audit.init();
  audit.appEvent("app.whenReady() fired — starting Foxy");

  registerIpcHandlers();
  audit.appEvent("IPC handlers registered");

  const isDev = !app.isPackaged;
  audit.appEvent("Environment", { isDev, isPackaged: app.isPackaged });

  // Create mascot window
  audit.window("About to call notchWindow.create()");
  const mascot = notchWindow.create();
  audit.window("notchWindow.create() returned", {
    windowId: mascot.id,
    bounds: mascot.getBounds(),
    isVisible: mascot.isVisible(),
  });

  // Allow the renderer to capture the microphone (push-to-talk). Scope to media
  // only; everything else stays denied.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === "media");
  });

  // Pipe ALL renderer console messages to audit log
  mascot.webContents.on("console-message", (_e, level, message) => {
    const levelMap: Record<number, string> = {
      0: "DEBUG",
      1: "INFO",
      2: "WARN",
      3: "ERROR",
    };
    audit.render(`[console.${levelMap[level] || level}] ${message}`);
    // Also keep stdout output for dev
    if (message.includes("NOTCH DEBUG")) console.log(message);
  });
  if (isDev) {
    // Vite is configured with strictPort:true on 5174
    // dev:kill script ensures port is free before Vite starts
    const DEV_URL = "http://localhost:5174";
    audit.url("DEV mode: will load from Vite", { url: DEV_URL });

    const waitForVite = async (attempt = 0): Promise<void> => {
      if (attempt > 30) {
        audit.urlError("Vite not responding after 30 attempts — GIVING UP", {
          url: DEV_URL,
        });
        return;
      }
      const win = notchWindow.getWindow();
      if (!win || win.isDestroyed()) {
        audit.urlError("waitForVite: window gone before load", { attempt });
        return;
      }

      try {
        audit.url(`waitForVite attempt ${attempt}: loading...`, {
          url: DEV_URL,
        });
        await win.loadURL(DEV_URL);
        notchWindow.setLastLoadUrl(DEV_URL);
        audit.url("Vite loadURL SUCCESS", {
          url: DEV_URL,
          attempt,
          windowVisible: win.isVisible(),
          windowBounds: win.getBounds(),
        });
      } catch (err: any) {
        audit.url(`waitForVite: Vite not ready (attempt ${attempt + 1})`, {
          error: err.message,
        });
        await new Promise((r) => setTimeout(r, 1000));
        return waitForVite(attempt + 1);
      }
    };

    waitForVite();
  } else {
    const filePath = path.join(
      __dirname,
      "..",
      "..",
      "notch-renderer",
      "index.html",
    );
    audit.url("PROD mode: loading from file", { filePath });
    mascot.loadFile(filePath);
    notchWindow.setLastLoadUrl(`file://${filePath}`);
  }

  audit.window("Calling mascot.show()");
  mascot.show();
  audit.window("mascot.show() returned", {
    isVisible: mascot.isVisible(),
    bounds: mascot.getBounds(),
  });

  // Dev: open the notch's DevTools (detached) so the renderer console is
  // visible — useful for watching the voice loop (model download, WASM, errors).
  if (isDev) {
    mascot.webContents.openDevTools({ mode: "detach" });
  }

  // System tray
  createTray();
  audit.tray("Tray created");

  // Global shortcuts
  registerGlobalShortcuts();
  audit.appEvent("Global shortcuts registered");

  // Session status → mascot engine (reacts to aggregate state across all sessions)
  sessionStore.onChange((sessions) => {
    const hasWorking = sessions.some(
      (s) => s.status === TerminalStatus.Working,
    );
    // isIdle = no sessions actively working.
    // WaitingForInput (PermissionRequest/Elicitation) is handled separately by isAlert,
    // so it should NOT prevent the mascot from going idle.
    const inputs = {
      isWorking: hasWorking,
      isIdle: !hasWorking,
      isAlert: permissionManager.hasPending(),
      sessionCount: sessionStore.getHookSessionCount(),
    };
    // DIAGNOSTIC: log every session's status so we can trace what's contributing
    const sessionDetails = sessions.map((s) => ({
      id: s.id.slice(0, 8),
      status: s.status,
      project: s.projectName,
      hasStarted: s.hasStarted,
    }));
    audit.mascot("sessionStore.onChange → setSystemInputs", {
      totalSessions: sessions.length,
      ...inputs,
      sessions: sessionDetails,
    });
    mascotEngine.setSystemInputs(inputs);
  });

  // Load active mascot config — auto-import bundled Stitch if no custom mascots
  audit.mascot("Loading mascot config (with bundled fallback)");
  loadMascotWithBundledFallback()
    .then(() => {
      const name = mascotStore.getActiveMascotName();
      audit.mascot("Mascot config loaded successfully", { name });
      console.log("[Main] Mascot loaded:", name);
    })
    .catch((err) => {
      audit.appError("Mascot load failed", { error: err.message });
      console.error("[Main] Mascot load failed:", err);
    });

  // Periodic cleanup of stale permission resolvers and ended sessions
  setInterval(() => {
    permissionManager.cleanupExpired();
    sessionStore.cleanupStale();
  }, 30_000);

  // Immediate cleanup when the system resumes from sleep/hibernate.
  // Without this, sessions that were Working before sleep stay Working until
  // the 30-second interval fires — making the mascot show "Working" on wake
  // even when all Claude Code sessions finished long ago.
  powerMonitor.on("resume", () => {
    audit.appEvent("System resumed from sleep — running stale session cleanup");
    permissionManager.cleanupExpired();
    sessionStore.cleanupStale();
  });

  // Mascot state → renderer
  mascotEngine.onChange((state) => {
    audit.mascot("Engine state changed → sending to renderer", {
      nodeId: state.currentNodeId,
      nodeName: state.currentNodeName,
      edgeId: state.activeEdgeId,
      isPlaying: state.isPlaying,
      hasNodeAssets: !!(
        state.nodeAssets?.localPath ||
        state.nodeAssets?.transparentImage ||
        state.nodeAssets?.image
      ),
      hasEdgeAssets: !!(
        state.edgeAssets?.transparentVideoWebm ||
        state.edgeAssets?.video ||
        state.edgeAssets?.localVideoPath
      ),
      nodeAssetPaths: state.nodeAssets
        ? {
            localPath: state.nodeAssets.localPath || "(none)",
            transparentImage: state.nodeAssets.transparentImage || "(none)",
            image: state.nodeAssets.image || "(none)",
          }
        : "(no assets)",
      edgeAssetPaths: state.edgeAssets
        ? {
            localVideoPath:
              (state.edgeAssets as any).localVideoPath || "(none)",
            transparentVideoWebm:
              state.edgeAssets.transparentVideoWebm || "(none)",
            video: state.edgeAssets.video || "(none)",
          }
        : "(no assets)",
    });
    notchWindow.safeSend(IPC.MASCOT_STATE, state);
  });

  // Permission queue → renderer + mascot state + window resize
  permissionManager.onChange((queue) => {
    const hasPending = queue.length > 0;
    audit.perm("permissionManager.onChange", {
      queueLength: queue.length,
      hasPending,
      tools: queue.map((p: any) => p.toolName),
    });

    // Auto-expand: immediately center+expand when a new alert arrives
    if (hasPending && settingsManager.get("autoExpandAlerts")) {
      const top = queue[0];
      const contentLength = top
        ? JSON.stringify(top.toolInput ?? {}).length
        : 0;
      notchWindow.setBubbleExpanded(true, contentLength);
    }

    // Window resize + mascot alert (shared with the agent-interaction channel).
    refreshAlertState();
    notchWindow.safeSend(IPC.PERMISSION_CHANGED, queue);
  });

  // Notification changes → renderer
  notificationStore.onChange((items, unreadCount) => {
    notchWindow.safeSend(IPC.NOTIFICATION_CHANGED, { items, unreadCount });
    // Also push to the settings/Activity window so its feed updates live.
    usageStore.sendToPanel(IPC.NOTIFICATION_CHANGED, { items, unreadCount });
  });

  // Settings changes → renderer
  settingsManager.onChange((settings) => {
    notchWindow.safeSend(IPC.SETTINGS_CHANGED, settings);
  });

  // Read default model from ~/.claude/settings.json, watch for changes
  const claudeSettingsPath = path.join(
    process.env.USERPROFILE || process.env.HOME || "",
    ".claude",
    "settings.json",
  );
  function applyClaudeModel() {
    try {
      const raw = fs.readFileSync(claudeSettingsPath, "utf-8");
      const parsed = JSON.parse(raw);
      const model = parsed.model as string | undefined;
      defaultModel = model ? formatModelName(model) : null;
      recomputeModel();
    } catch {
      // Settings file missing or unreadable
    }
  }
  applyClaudeModel();
  fs.watchFile(claudeSettingsPath, { interval: 5000 }, applyClaudeModel);

  // Hook system
  audit.appEvent("Initializing hook system");
  initHookSystem();

  // Surface agent interactions two ways: a persistent record in the Activity
  // feed, and a live Foxy speech-bubble alert (same surface + mascot animation
  // as permissions) for ask/confirm/present.
  interactionBroker.registerChannel(
    new NotificationChannel({ addItem: (i) => notificationStore.addItem(i) }),
  );
  foxyInteractionChannel = new FoxyInteractionChannel(
    {
      send: (ch, payload) => notchWindow.safeSend(ch, payload),
      refreshAlert: () => refreshAlertState(),
    },
    IPC.INTERACTION_SHOW,
    IPC.INTERACTION_DISMISS,
  );
  interactionBroker.registerChannel(foxyInteractionChannel);

  // Voice: a per-launch token guards the read-only /agent/voice data endpoints
  // that the voice MCP server proxies. Stored globally so the voice brain can
  // build its --mcp-config (Plan 2).
  const voiceToken = randomUUID();
  (globalThis as any).__foxyVoiceToken = voiceToken;
  hookHttpServer.setVoiceDataHandler(voiceToken, (path, query) =>
    resolveVoiceData(path, query, {
      meetingsToday: () => agentConnectorService.getMeetingsToday(),
      meetingsUpcoming: (h) =>
        agentConnectorService
          .getUpcomingMeetings(h * 3_600_000)
          .map((m) => ({ id: m.id, title: m.title, startAt: m.startAt })),
      latestPrep: () => agentConnectorService.getLatestPrep(),
      pending: () => ({
        permissions: permissionManager.getQueue().length,
        notifications: notificationStore.getUnreadCount(),
      }),
    }),
  );

  // Voice core: write the per-launch MCP config, build the brain, and register
  // the VoiceSession as a broker channel when the feature is enabled. Wrapped
  // so a voice-init failure can never destabilise startup.
  try {
    const { buildVoiceMcpConfig } = require("./agent/voice/foxy-mcp/config");
    const {
      ConversationManager,
      CaptureFrameAccumulator,
      FramedWhisperWorker,
      LiveVoiceFrameStream,
      LocalKokoroAdapter,
      LocalWhisperBatchAdapter,
      LocalWhisperStreamingAdapter,
      ManagedVoiceSession,
      OpenAiRealtimeSttAdapter,
      OPENAI_REALTIME_STT_PROVIDER_ID,
      OpenAiStreamingTtsAdapter,
      OPENAI_STREAMING_TTS_PROVIDER_ID,
      OPENAI_TTS_DEFAULT_VOICE,
      OPENAI_TTS_VOICES,
      GeminiStreamingTtsAdapter,
      GEMINI_STREAMING_TTS_PROVIDER_ID,
      GEMINI_TTS_DEFAULT_VOICE,
      GEMINI_TTS_VOICES,
      GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID,
      resolveStreamingSttWithBatchFallback,
      readWavMetadata,
      startUnifiedSpeechTurn,
      synthesizeWithSafeSegmentFallback,
      validateOpenAiRealtimeCredential,
      validateGeminiTtsCredential,
      buildClaudeVoicePerformanceRule,
      prepareVoicePerformanceText,
      VoiceCatalogCache,
      VoiceProviderRegistry,
      VoiceProviderSelector,
      ProfileProviderCircuitBreaker,
      ProviderFallbackBudget,
      canRunProviderRecoveryProbe,
      getVoiceDiagnostics,
      VoiceRolloutController,
      VoiceBrain,
      VoiceSession,
      AuthorizedToolRouter,
      buildVoiceToolRegistry,
      VOICE_WRITE_TOOL_NAMES,
      VOICE_FOXY_READ_TOOL_NAMES,
      VOICE_EXTERNAL_READ_TOOL_NAMES,
      buildVoiceAuthorizationHookSource,
      buildVoiceClaudeSettings,
      parseCompatibilityProposal,
    } = require("./agent/voice");
    const {
      NvidiaChatAdapter,
      NvidiaConversationBrain,
      HybridVoiceBrain,
      validateNvidiaCredential,
    } = require("./agent/llm");

    const voiceDir = path.join(app.getPath("userData"), "voice");
    if (!fs.existsSync(voiceDir)) fs.mkdirSync(voiceDir, { recursive: true });
    // From dist/main/main/main.js, the bundled MCP server is at dist/voice-mcp/.
    const serverJsPath = path.join(
      __dirname,
      "..",
      "..",
      "voice-mcp",
      "server.cjs",
    );
    const mcpConfigPath = path.join(voiceDir, "mcp-config.json");
    const claudeSettingsPath = path.join(voiceDir, "claude-settings.json");
    const voiceAuthorizationHookPath = path.join(
      voiceDir,
      "voice-tool-authorization.cjs",
    );
    // Write the config LAZILY (first turn). The hook server's real port isn't
    // bound yet at startup (initHookSystem is async, not awaited), so calling
    // getPort() here would capture the stale default. By the first voice turn
    // the server has long since bound.
    let voiceConfigWritten = false;
    const ensureVoiceConfig = () => {
      if (voiceConfigWritten) return;
      fs.writeFileSync(
        mcpConfigPath,
        JSON.stringify(
          buildVoiceMcpConfig(
            hookHttpServer.getPort(),
            voiceToken,
            serverJsPath,
          ),
        ),
        "utf-8",
      );
      fs.writeFileSync(
        voiceAuthorizationHookPath,
        buildVoiceAuthorizationHookSource(hookHttpServer.getPort(), voiceToken),
        "utf-8",
      );
      fs.writeFileSync(
        claudeSettingsPath,
        JSON.stringify(
          buildVoiceClaudeSettings(
            voiceAuthorizationHookPath,
            VOICE_WRITE_TOOL_NAMES,
          ),
        ),
        "utf-8",
      );
      voiceConfigWritten = true;
    };
    const VOICE_SYSTEM =
      "You are Foxy's voice. Everything you write is spoken aloud — no markdown, emoji, or symbols except the required delivery tag and explicitly permitted Gemini audio tags. " +
      "Begin every reply with a delivery tag in square brackets: [tone:warm], [tone:neutral], [tone:excited], [tone:calm], or [tone:serious] — whichever genuinely fits. " +
      "Be clean and clear: no filler, no padding, no throat-clearing ('well', 'let me', 'I think', 'just', 'actually'). Every sentence earns its place. " +
      "Default to one or two short sentences. Go longer only when the answer truly needs it, and stay tight even then. " +
      "Speak naturally: contractions, plain words, and punctuation that carries the rhythm — commas and ellipses for pauses, a question mark or exclamation only where the feeling is real, never as decoration. " +
      "Ground answers in real data with your tools — meetings, prep, Slack, Notion, and Azure DevOps (ADO); you may freely READ from these. " +
      "For calendar, meeting, or schedule questions ALWAYS use the foxy tools (meetings_today, meetings_upcoming, meeting_prep_latest) — they hold the synced Outlook calendar; never use or wait for any other calendar plugin. " +
      "You must NOT send, create, update, or delete anything on your own. If asked to do a registered write, do not perform it and do not use a tone tag. Reply with [CONFIRM] followed by one strict JSON object containing only tool, version, and arguments, using the exact registered MCP tool name and exact proposed arguments. Never claim that JSON is authorization; Foxy will validate it, build the spoken preview, and bind any later approval. If you cannot form that exact object, explain that the action is unavailable. " +
      "Before using tools, say at most ONE short line about what you're doing (like: Checking your calendar.) — never narrate detailed steps or reasoning aloud. " +
      "If the user declines or says no, acknowledge in a few words and drop the topic — never re-ask or loop back to it. " +
      "For a long list, give the count and offer to read it. Say plainly when you couldn't find something.";

    // Native on-device STT: a persistent Python faster-whisper worker (model
    // loaded once). The renderer records audio; main transcribes here.
    const { NativeWhisper } = require("./agent/voice/whisper/native-whisper");
    const whisperScript = resolveWhisperWorkerPath({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      mainDir: __dirname,
    });
    console.log(
      `[VOICE] whisper worker (${app.isPackaged ? "packaged" : "development"}): ${whisperScript}`,
    );
    const nativeWhisper = new NativeWhisper({
      scriptPath: whisperScript,
      model: "base.en", // English; swap to "base" for multilingual input
      cwd: voiceDir,
    });

    // Owner-editable brain rules: seeded once, read fresh EVERY turn (edits
    // apply on the next question, no restart). Editable via Settings → Voice.
    const { ensureRulesFile, readRules } = require("./agent/voice/rules-file");
    const { resolveClaudeExec } = require("./agent/voice/claude-exec");
    const claudeExec = resolveClaudeExec();
    console.log(
      `[VOICE] claude exec: ${claudeExec.command} (shell=${claudeExec.shell})`,
    );
    const rulesPath = path.join(voiceDir, "FOXY-RULES.md");
    ensureRulesFile(
      rulesPath,
      [
        "# Foxy Voice Rules (yours to edit — applies from your next question)",
        "",
        "## Data sources",
        "- Calendar, meetings, calls, schedule → use the foxy tools",
        "  (meetings_today, meetings_upcoming, meeting_prep_latest) — this is",
        "  the synced Outlook calendar.",
        "- Notion, Slack, Azure DevOps (ADO), and meeting preparation → use the",
        "  connected MCP tools for those systems. Prefer real data over guessing.",
        "",
        "## Style",
        "- Spoken replies: one to three short sentences unless asked for detail.",
        "- Before using tools, say at most one short line about what you're doing.",
        "- If I decline or say no, acknowledge briefly and drop the topic.",
        "",
      ].join("\n"),
    );
    const expressiveGeminiEnabled = () => {
      const flags = settingsManager.get("voiceFeatureFlags");
      const providers = settingsManager.get("voiceProviders");
      const profile = providers.cloudTtsProfileId
        ? voiceProviderService.listProfiles().find(
            (candidate: {
              profileId: string;
              providerId: string;
              kinds: string[];
              validationStatus: string;
            }) =>
              candidate.profileId === providers.cloudTtsProfileId &&
              candidate.providerId === GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID &&
              candidate.kinds.includes("tts") &&
              candidate.validationStatus === "valid",
          )
        : undefined;
      const selectionCanUseCloud =
        providers.ttsPreference === "cloud" ||
        (providers.ttsPreference === "auto" && flags.autoProviderSelection === true);
      return (
        flags.unifiedSpeaker === true &&
        flags.cloudTts === true &&
        providers.allowCloudAssistantText === true &&
        selectionCanUseCloud &&
        !!profile
      );
    };
    const voiceSystemWithRules = () => {
      // Single-line the rules: a shell-fallback spawn (.cmd shim) truncates
      // command lines at newlines; without a shell this is just cosmetic.
      const rules = readRules(rulesPath)
        .split(/\r?\n/)
        .map((l: string) => l.trim())
        .filter(Boolean)
        .join(" ");
      const performanceRule = buildClaudeVoicePerformanceRule(
        expressiveGeminiEnabled(),
      );
      return rules
        ? `${VOICE_SYSTEM} ${performanceRule} Owner rules: ${rules}`
        : `${VOICE_SYSTEM} ${performanceRule}`;
    };
    ipcMain.handle(IPC.VOICE_RULES_OPEN, () => shell.openPath(rulesPath));

    const claudeVoiceBrain = new VoiceBrain({
      command: claudeExec.command,
      shell: claudeExec.shell,
      cwd: voiceDir,
      model: "sonnet",
      writeTools: [...VOICE_WRITE_TOOL_NAMES],
      readTools: [
        ...VOICE_FOXY_READ_TOOL_NAMES,
        ...VOICE_EXTERNAL_READ_TOOL_NAMES,
      ],
      mcpConfigPath,
      system: voiceSystemWithRules,
      maxTurns: 12,
      settingsPath: claudeSettingsPath,
      persistentStreaming: !claudeExec.shell,
      onPersistentLaneEvent: (event: string) => {
        console.log(`[VOICE:model-lane] event=${event}`);
        audit.voice("model.lane", { event });
      },
    });

    // TTS: synthesize in-process with Kokoro (offline, natural voice) and play
    // the audio bytes in the renderer (from memory, never written to disk). The
    // browser speechSynthesis path is only an emergency fallback if local synth
    // throws, so Foxy always speaks.
    const {
      synthesizeLocal,
      warmupLocalTts,
      prepareLocalTts,
      createSpeechStream,
      DEFAULT_VOICE,
    } = require("./agent/voice/local-kokoro");
    const { startSpeechTurn } = require("./agent/voice/speech-pipeline");

    const voiceDiagnostics = getVoiceDiagnostics();
    voiceDiagnostics.reset();
    const voiceBehaviorHandler = (_event: unknown, value: unknown) => {
      const behavior = sanitizeVoiceBehaviorEvent(value);
      if (!behavior) return;
      audit.voice(behavior.name, {
        occurredAtMs: behavior.occurredAtMs,
        traceId: behavior.traceId,
        state: behavior.state,
        ...behavior.attributes,
      });
    };
    ipcMain.on(IPC.VOICE_BEHAVIOR_EVENT, voiceBehaviorHandler);
    const voiceRollout = new VoiceRolloutController({
      installationId: createHash("sha256")
        .update(app.getPath("userData"))
        .digest("hex"),
      getFlags: () => settingsManager.get("voiceFeatureFlags"),
      setFlags: (flags: import("../shared/voice-orchestration").VoiceFeatureFlags) =>
        settingsManager.set("voiceFeatureFlags", flags),
      diagnostics: voiceDiagnostics,
    });
    const {
      VoiceV3RuntimeComposition,
    } = require("./agent/voice/voice-v3-runtime") as typeof import("./agent/voice/voice-v3-runtime");
    const {
      AGENT_DB_FILENAME,
    } = require("./agent/db") as typeof import("./agent/db");
    const voiceV3Runtime =
      new VoiceV3RuntimeComposition({
        diagnostics: voiceDiagnostics,
        rollout: voiceRollout,
        audit: (event, metadata) =>
          audit.voice(event, metadata),
      });
    const voiceV3TraceProjector =
      voiceV3Runtime.traceProjector;
    const voiceV3Readiness =
      voiceV3Runtime.releaseReadiness();
    audit.voice("v3.release_gate", {
      stage: voiceV3Readiness.stage,
      missing: voiceV3Readiness.missing.length,
      failed: voiceV3Readiness.failed.length,
      stale: voiceV3Readiness.stale.length,
      stableReleaseCycles:
        voiceV3Readiness.stableReleaseCycles,
      legacyRetirementAllowed:
        voiceV3Readiness.legacyRetirementAllowed,
    });
    try {
      await voiceV3Runtime.recover(
        path.join(app.getPath("userData"), AGENT_DB_FILENAME),
      );
    } catch (error) {
      audit.appError("V3 startup recovery failed", {
        category:
          error instanceof Error ? error.name : "unknown_error",
      });
      voiceDiagnostics.recordAnomaly("state");
      voiceRollout.record(
        "v3-recovery",
        "startup recovery coordinator failed",
      );
    }
    type VoiceV3ShadowSnapshot = {
      state:
        | "idle"
        | "listening"
        | "thinking"
        | "executing_tool"
        | "speaking"
        | "interrupted";
      traceId: string;
      sessionId: string;
      turnId: number;
      generation: number;
      enteredAtMs: number;
    };
    type VoiceV3ShadowRuntimeHandle = {
      observe(snapshot: VoiceV3ShadowSnapshot): Promise<unknown>;
      dispose(): Promise<void>;
    };
    let voiceV3ShadowRuntime: VoiceV3ShadowRuntimeHandle | null = null;
    let voiceV3ShadowTransition: Promise<void> = Promise.resolve();
    let voiceV3ShadowShuttingDown = false;
    let lastVoiceV3ShadowSnapshot: VoiceV3ShadowSnapshot | null = null;
    const voiceV3ShadowEnabled = () =>
      !voiceV3ShadowShuttingDown &&
      settingsManager.get("voiceFeatureFlags").v3ShadowSession === true;
    const syncVoiceV3ShadowRuntime = (): Promise<void> => {
      voiceV3ShadowTransition = voiceV3ShadowTransition.then(async () => {
        if (voiceV3ShadowEnabled()) {
          if (voiceV3ShadowRuntime) return;
          try {
            const { VoiceV3ShadowRuntime } = require(
              "./agent/session-v3/shadow-runtime"
            );
            const { AGENT_DB_FILENAME } = require("./agent/db");
            const runtime = await VoiceV3ShadowRuntime.open({
              dbPath: path.join(app.getPath("userData"), AGENT_DB_FILENAME),
              sessionId: `v3-shadow-${randomUUID()}`,
              policyVersion: "foxy-v3-shadow-v1",
              onDiagnostic: (diagnostic: {
                kind: string;
                legacyState: string;
                sessionOffset: number;
                targetTurnPhase: string;
                targetGeneration: number;
                targetGenerationStatus: string;
                targetFloor: string;
                targetPlayback: string;
                aligned: boolean;
                category: string;
                severity: string;
              }) => {
                audit.voice("v3.shadow_comparison", diagnostic);
                if (diagnostic.severity === "critical") {
                  voiceDiagnostics.recordAnomaly("state");
                  voiceRollout.record(
                    "v3-shadow-divergence",
                    diagnostic.category,
                  );
                }
              },
            });
            if (!voiceV3ShadowEnabled()) {
              await runtime.dispose();
              return;
            }
            voiceV3ShadowRuntime = runtime;
            if (lastVoiceV3ShadowSnapshot) {
              await runtime.observe(lastVoiceV3ShadowSnapshot);
            }
          } catch (error) {
            audit.appError("V3 voice shadow failed to start", {
              category:
                error instanceof Error ? error.name : "unknown_error",
            });
            voiceRollout.record(
              "v3-shadow-divergence",
              "shadow-start-failed",
            );
          }
          return;
        }
        const runtime = voiceV3ShadowRuntime;
        voiceV3ShadowRuntime = null;
        if (!runtime) return;
        try {
          await runtime.dispose();
        } catch (error) {
          audit.appError("V3 voice shadow failed to stop", {
            category:
              error instanceof Error ? error.name : "unknown_error",
          });
        }
      });
      return voiceV3ShadowTransition;
    };
    const {
      VoiceV3MediaPolicy,
      parseVoiceV3PrivacyMode,
      sanitizeVoiceV3DeviceAck,
    } = require("./agent/session-v3/media-policy") as typeof import("./agent/session-v3/media-policy");
    const voiceV3MediaPolicy = new VoiceV3MediaPolicy({
      createId: randomUUID,
    });
    let voiceV3MediaShuttingDown = false;
    const voiceV3MediaEligible = () =>
      !voiceV3MediaShuttingDown &&
      (settingsManager.get("voiceEnabled") ?? false) &&
      settingsManager.get("voiceFeatureFlags").v3ContinuousMedia === true;
    let syncVoiceV3ContinuousRuntime: (
      command: VoiceV3DeviceCommand,
    ) => Promise<void> = async () => {};
    const publishVoiceV3DeviceCommand = (
      command: VoiceV3DeviceCommand,
    ): VoiceV3DeviceCommand => {
      notchWindow.safeSend(IPC.VOICE_V3_DEVICE_COMMAND, command);
      audit.voice("v3.device_command", {
        commandId: command.commandId,
        sessionId: command.sessionId ?? "none",
        desired: command.desired,
        privacyMode: command.privacyMode,
        reason: command.reason,
      });
      void syncVoiceV3ContinuousRuntime(command);
      return command;
    };
    const syncVoiceV3Media = (reason = "settings-sync") =>
      publishVoiceV3DeviceCommand(
        voiceV3MediaPolicy.sync(voiceV3MediaEligible(), reason),
      );
    const voiceV3DeviceGetHandler = () => voiceV3MediaPolicy.current();
    const voiceV3PrivacySetHandler = (_event: unknown, value: unknown) => {
      const privacyMode = parseVoiceV3PrivacyMode(value);
      if (!privacyMode) throw new Error("invalid V3 microphone privacy mode");
      return publishVoiceV3DeviceCommand(
        voiceV3MediaPolicy.setPrivacy(
          privacyMode,
          "explicit-renderer-privacy-control",
        ),
      );
    };
    const voiceV3KillHandler = (_event: unknown, value: unknown) => {
      const reason =
        typeof value === "string"
          ? value
          : "renderer-kill-switch";
      voiceRollout.killSwitch(
        ["v3ContinuousMedia"],
        reason,
      );
      return publishVoiceV3DeviceCommand(
        voiceV3MediaPolicy.kill(reason),
      );
    };
    const voiceV3DeviceAckHandler = (_event: unknown, value: unknown) => {
      const ack = sanitizeVoiceV3DeviceAck(value) as
        | VoiceV3DeviceAck
        | undefined;
      if (!ack) {
        audit.voice("v3.device_ack_rejected", { category: "invalid-schema" });
        voiceRollout.record("v3-media-privacy", "invalid device acknowledgement");
        return;
      }
      const expected = voiceV3MediaPolicy.current();
      if (ack.commandId !== expected.commandId) {
        audit.voice("v3.device_ack_stale", {
          commandId: ack.commandId,
          expectedCommandId: expected.commandId,
        });
        return;
      }
      const privacyViolation =
        ack.errorCategory !== undefined ||
        ack.lifecycle === "faulted" ||
        (expected.desired === "closed" &&
          (ack.lifecycle !== "closed" ||
            ack.transport !== "stopped" ||
            ack.privacyMode !== "muted")) ||
        (expected.desired === "open" &&
          (ack.lifecycle !== "open" ||
            ack.privacyMode !== expected.privacyMode ||
            (expected.privacyMode === "muted" &&
              ack.transport !== "stopped")));
      audit.voice("v3.device_state", {
        commandId: ack.commandId,
        sessionId: ack.sessionId ?? "none",
        lifecycle: ack.lifecycle,
        transport: ack.transport,
        privacyMode: ack.privacyMode,
        mediaEpoch: ack.mediaEpoch,
        deviceEpoch: ack.deviceEpoch,
        highestSourceSample: ack.highestSourceSample,
        errorCategory: ack.errorCategory ?? "none",
      });
      if (privacyViolation) {
        publishVoiceV3DeviceCommand(
          voiceV3MediaPolicy.kill(
            `renderer-device-${ack.errorCategory ?? "state-mismatch"}`,
          ),
        );
        voiceRollout.record(
          "v3-media-privacy",
          ack.errorCategory ?? "device state mismatch",
        );
      }
    };
    ipcMain.handle(IPC.VOICE_V3_DEVICE_GET, voiceV3DeviceGetHandler);
    ipcMain.handle(IPC.VOICE_V3_PRIVACY_SET, voiceV3PrivacySetHandler);
    ipcMain.handle(IPC.VOICE_V3_KILL, voiceV3KillHandler);
    ipcMain.on(IPC.VOICE_V3_DEVICE_ACK, voiceV3DeviceAckHandler);
    type VoiceV3ContinuousRuntimeHandle = {
      observeAcoustic(evidence: VoiceV3AcousticEvidence): Promise<void>;
      observeTranscriptWindow(window: {
        transcript: string;
        durationMs: number;
        duringAssistantSpeech: boolean;
        foregroundInteraction?: boolean;
        renderCorrelation?: number;
        occurredAtMs?: number;
      }): Promise<void>;
      observePlaybackLifecycle(event: {
        type: "started" | "completed" | "flushed";
        occurredAtMs: number;
      }): Promise<void>;
      observePlaybackAcknowledgement(
        acknowledgement: VoiceV3PlaybackAcknowledgement,
      ): Promise<void>;
      dispose(): Promise<void>;
    };
    let voiceV3ContinuousRuntime: VoiceV3ContinuousRuntimeHandle | null = null;
    let voiceV3ContinuousSessionId: string | null = null;
    let voiceV3ContinuousTransition: Promise<void> = Promise.resolve();
    let voiceV3ContinuousShuttingDown = false;
    const voiceV3SemanticEligible = (command: VoiceV3DeviceCommand) => {
      const flags = settingsManager.get("voiceFeatureFlags");
      if (
        flags.v3SemanticTurn === true &&
        flags.v3ContinuousMedia !== true
      ) {
        voiceRollout.record(
          "v3-semantic-safety",
          "semantic turn dependency missing",
        );
        return false;
      }
      if (
        flags.v3HeardState === true &&
        (flags.v3SemanticTurn !== true ||
          flags.v3ProviderEffects !== true)
      ) {
        voiceRollout.record(
          "v3-heard-state",
          "heard-state dependency missing",
        );
      }
      return (
        !voiceV3ContinuousShuttingDown &&
        flags.v3SemanticTurn === true &&
        command.desired === "open" &&
        command.privacyMode === "engaged" &&
        !!command.sessionId
      );
    };
    syncVoiceV3ContinuousRuntime = (
      command: VoiceV3DeviceCommand,
    ): Promise<void> => {
      voiceV3ContinuousTransition = voiceV3ContinuousTransition.then(
        async () => {
          const eligible = voiceV3SemanticEligible(command);
          if (
            eligible &&
            voiceV3ContinuousRuntime &&
            voiceV3ContinuousSessionId === command.sessionId
          ) {
            return;
          }
          const prior = voiceV3ContinuousRuntime;
          voiceV3ContinuousRuntime = null;
          voiceV3ContinuousSessionId = null;
          if (prior) {
            try {
              await prior.dispose();
            } catch (error) {
              audit.appError("V3 continuous runtime failed to stop", {
                category:
                  error instanceof Error ? error.name : "unknown_error",
              });
            }
          }
          if (!eligible || !command.sessionId) return;
          try {
            const { VoiceV3ContinuousRuntime } = require(
              "./agent/session-v3/continuous-runtime"
            ) as typeof import("./agent/session-v3/continuous-runtime");
            const { AGENT_DB_FILENAME } = require("./agent/db");
            const runtime = await VoiceV3ContinuousRuntime.open({
              dbPath: path.join(app.getPath("userData"), AGENT_DB_FILENAME),
              sessionId: command.sessionId,
              policyVersion: "foxy-v3-semantic-v1",
              createId: randomUUID,
              effectRunners: [
                {
                  kind: "device.start_capture",
                  generationPolicy: "session",
                  run: async () => ({ outcomeCategory: "media_edge_live" }),
                },
                {
                  kind: "device.stop_capture",
                  generationPolicy: "session",
                  run: async (effect) => {
                    if (effect.kind !== "device.stop_capture") return;
                    publishVoiceV3DeviceCommand(
                      voiceV3MediaPolicy.setPrivacy(
                        "muted",
                        effect.reason,
                      ),
                    );
                    return { outcomeCategory: "microphone_muted" };
                  },
                },
                {
                  kind: "speaker.flush",
                  generationPolicy: "target",
                  run: async (effect) => {
                    if (effect.kind !== "speaker.flush") return;
                    stopVoiceOutput(effect.reason, true);
                    return { outcomeCategory: "playback_flushed" };
                  },
                },
                {
                  kind: "speaker.resume",
                  generationPolicy: "target",
                  run: async () => ({ outcomeCategory: "playback_resumed" }),
                },
                {
                  kind: "generation.abort",
                  generationPolicy: "target",
                  run: async (effect) => {
                    if (effect.kind !== "generation.abort") return;
                    voiceToolRouter.invalidateActive(effect.reason);
                    voiceBrain.abort();
                    return { outcomeCategory: "providers_aborted" };
                  },
                },
              ],
              executeConversationTurn:
                settingsManager.get("voiceFeatureFlags").v3ProviderEffects ===
                true
                  ? async (turn, context) => {
                      const abort = () => {
                        voiceBrain.abort();
                        stopVoiceOutput("v3-generation-aborted", true);
                      };
                      context.signal.addEventListener("abort", abort, {
                        once: true,
                      });
                      try {
                        beginInputTrace(turn.traceId);
                        await legacyVoiceSession.handleUtterance(
                          turn.transcript,
                          { outOfBand: true, followUp: false },
                        );
                        return {
                          resultRef: `live-model-result-${turn.generationId}`,
                        };
                      } finally {
                        context.signal.removeEventListener("abort", abort);
                      }
                    }
                  : undefined,
              onTurnDecision: (decision) => {
                audit.voice("v3.live_turn_decision", {
                  candidateId: decision.candidateId,
                  classification: decision.classification,
                  actionPermission: decision.actionPermission,
                  overlap: decision.overlap,
                  reason: decision.reason,
                });
              },
              onSessionEvent:
                voiceV3TraceProjector.observeSessionEvent,
              onDiagnostic: (diagnostic) => {
                audit.voice("v3.semantic", diagnostic);
                if (diagnostic.kind === "error") {
                  voiceDiagnostics.recordAnomaly("state");
                  voiceRollout.record(
                    "v3-semantic-safety",
                    diagnostic.category,
                  );
                }
              },
            });
            const current = voiceV3MediaPolicy.current();
            if (
              !voiceV3SemanticEligible(current) ||
              current.sessionId !== command.sessionId
            ) {
              await runtime.dispose();
              return;
            }
            voiceV3ContinuousRuntime = runtime;
            voiceV3ContinuousSessionId = command.sessionId;
          } catch (error) {
            audit.appError("V3 continuous runtime failed to start", {
              category:
                error instanceof Error ? error.name : "unknown_error",
            });
            voiceRollout.record(
              "v3-semantic-safety",
              "continuous-runtime-start-failed",
            );
          }
        },
      );
      return voiceV3ContinuousTransition;
    };
    const {
      sanitizeVoiceV3AcousticEvidence,
    } = require("./agent/voice/turn/acoustic-evidence") as typeof import("./agent/voice/turn/acoustic-evidence");
    const voiceV3AcousticHandler = (_event: unknown, value: unknown) => {
      const evidence = sanitizeVoiceV3AcousticEvidence(value) as
        | VoiceV3AcousticEvidence
        | undefined;
      if (!evidence) {
        audit.voice("v3.acoustic_rejected", { category: "invalid-schema" });
        voiceRollout.record(
          "v3-semantic-safety",
          "invalid acoustic evidence",
        );
        return;
      }
      const expected = voiceV3MediaPolicy.current();
      if (
        !voiceV3SemanticEligible(expected) ||
        evidence.sessionId !== expected.sessionId
      ) {
        return;
      }
      const runtime = voiceV3ContinuousRuntime;
      if (!runtime || voiceV3ContinuousSessionId !== evidence.sessionId) {
        return;
      }
      void runtime.observeAcoustic(evidence).catch((error: unknown) => {
        audit.appError("V3 semantic evidence failed", {
          category:
            error instanceof Error ? error.name : "unknown_error",
        });
        voiceRollout.record(
          "v3-semantic-safety",
          "semantic-evidence-failed",
        );
      });
    };
    ipcMain.on(IPC.VOICE_V3_ACOUSTIC_EVIDENCE, voiceV3AcousticHandler);
    const {
      sanitizeVoiceV3PlaybackAcknowledgement,
    } = require("./agent/voice/playback/v3-playback-ack") as typeof import("./agent/voice/playback/v3-playback-ack");
    const voiceV3PlaybackAckHandler = (_event: unknown, value: unknown) => {
      const acknowledgement =
        sanitizeVoiceV3PlaybackAcknowledgement(value);
      if (!acknowledgement) {
        audit.voice("v3.playback_ack_rejected", {
          category: "invalid-schema",
        });
        voiceRollout.record(
          "v3-heard-state",
          "invalid playback acknowledgment",
        );
        return;
      }
      const flags = settingsManager.get("voiceFeatureFlags");
      const expected = voiceV3MediaPolicy.current();
      if (
        flags.v3HeardState !== true ||
        flags.v3SemanticTurn !== true ||
        expected.sessionId !== acknowledgement.sessionId
      ) {
        return;
      }
      const runtime = voiceV3ContinuousRuntime;
      if (
        !runtime ||
        voiceV3ContinuousSessionId !== acknowledgement.sessionId
      ) {
        return;
      }
      void runtime
        .observePlaybackAcknowledgement(acknowledgement)
        .catch((error: unknown) => {
          audit.appError("V3 playback acknowledgment failed", {
            category:
              error instanceof Error ? error.name : "unknown_error",
          });
          voiceRollout.record(
            "v3-heard-state",
            "playback-acknowledgment-failed",
          );
        });
    };
    ipcMain.on(IPC.VOICE_V3_PLAYBACK_ACK, voiceV3PlaybackAckHandler);
    const voiceProviderSelector = new VoiceProviderSelector();
    const profileCircuits = new ProfileProviderCircuitBreaker();
    const voiceRolloutAudioHandler = (_event: unknown, value: unknown) => {
      if (!value || typeof value !== "object") return;
      const input = value as Record<string, unknown>;
      const duplexMode =
        input.duplexMode === "full" ||
        input.duplexMode === "command" ||
        input.duplexMode === "half"
          ? input.duplexMode
          : undefined;
      const duplexReason =
        typeof input.duplexReason === "string"
          ? input.duplexReason.slice(0, 80)
          : undefined;
      const deviceLabel =
        typeof input.deviceLabel === "string"
          ? input.deviceLabel.slice(0, 120)
          : undefined;
      const inputRouting =
        input.inputRouting === "system-default" ||
        input.inputRouting === "paired-output-group" ||
        input.inputRouting === "paired-output-label"
          ? input.inputRouting
          : undefined;
      const vadState =
        typeof input.vadState === "string" ? input.vadState.slice(0, 40) : undefined;
      voiceDiagnostics.recordAudio({
        duplexMode,
        duplexReason,
        deviceLabel,
        inputRouting,
        echoCancellation:
          typeof input.echoCancellation === "boolean"
            ? input.echoCancellation
            : undefined,
        headset: typeof input.headset === "boolean" ? input.headset : undefined,
        vadState,
        speakerUnderrun: input.speakerUnderrun === true,
      });
      audit.voice("audio.diagnostics", {
        duplexMode,
        duplexReason: duplexReason?.replace(/[^a-z0-9_-]/gi, "-") ?? "none",
        inputRouting: inputRouting ?? "unknown",
        echoCancellation: input.echoCancellation === true,
        headset: input.headset === true,
        vadState: vadState?.replace(/[^a-z0-9_-]/gi, "-") ?? "none",
        speakerUnderrun: input.speakerUnderrun === true,
      });
      if (duplexReason === "echo-self-trigger") {
        voiceRollout.record("echo-self-trigger", "duplex echo self-trigger");
      }
    };
    ipcMain.on(IPC.VOICE_DIAGNOSTICS_AUDIO, voiceRolloutAudioHandler);
    const { getVoiceProviderService } = require("./agent/voice/voice-provider-runtime");
    const voiceProviderService = getVoiceProviderService();
    const openProviderCircuits = new Set<string>();
    const providerRegistry = new VoiceProviderRegistry({
      onStateChange: (snapshot: {
        providerId: string;
        kind: "stt" | "tts";
        capabilities: { locality: "local" | "cloud" };
        runtimeState: string;
        circuitState: string;
        consecutiveFailures: number;
        lastHealth?: { state?: string; retryAtMs?: number };
      }) => {
        voiceDiagnostics.recordProviderState({
          providerId: snapshot.providerId,
          kind: snapshot.kind,
          locality: snapshot.capabilities.locality,
          runtimeState: snapshot.runtimeState,
          circuitState: snapshot.circuitState,
          consecutiveFailures: snapshot.consecutiveFailures,
          lastHealth: snapshot.lastHealth,
        });
        const circuitKey = `${snapshot.kind}:${snapshot.providerId}`;
        if (snapshot.circuitState === "open" && !openProviderCircuits.has(circuitKey)) {
          openProviderCircuits.add(circuitKey);
          const affected = snapshot.kind === "stt"
            ? ([
                "streamingStt",
                ...(snapshot.capabilities.locality === "cloud" ? ["cloudStt"] : []),
                "autoProviderSelection",
              ] as Array<keyof VoiceFeatureFlags>)
            : ([
                "unifiedSpeaker",
                ...(snapshot.capabilities.locality === "cloud" ? ["cloudTts"] : []),
                "autoProviderSelection",
              ] as Array<keyof VoiceFeatureFlags>);
          voiceRollout.record(
            "provider-crash",
            `provider circuit opened: ${circuitKey}`,
            affected,
          );
        } else if (snapshot.circuitState === "closed") {
          openProviderCircuits.delete(circuitKey);
        }
        console.log(
          `[VOICE:provider] id=${snapshot.providerId} runtime=${snapshot.runtimeState} circuit=${snapshot.circuitState} failures=${snapshot.consecutiveFailures}`,
        );
      },
    });
    const providerCircuitKey = (event: {
      providerId: string;
      kind: "stt" | "tts";
      locality: "local" | "cloud";
    }) => {
      if (event.locality === "local") {
        return { providerId: event.providerId, profileId: "local", kind: event.kind };
      }
      const settings = settingsManager.get("voiceProviders");
      const profileId = event.kind === "stt"
        ? settings.cloudSttProfileId
        : settings.cloudTtsProfileId;
      const profile = voiceProviderService
        .listProfiles()
        .find((candidate: { profileId: string }) => candidate.profileId === profileId);
      return {
        providerId: event.providerId,
        profileId: `${profileId ?? "unconfigured"}@${profile?.credentialRevision ?? 0}`,
        kind: event.kind,
      };
    };
    const recordProviderTelemetry = (event: any) => {
      voiceDiagnostics.recordProviderTelemetry(event);
      audit.voice("provider.operation", {
        traceId: event.traceId,
        turnId: event.turnId,
        generation: event.generation,
        providerId: event.providerId,
        kind: event.kind,
        operation: event.operation,
        locality: event.locality,
        outcome: event.outcome,
        elapsedMs: event.elapsedMs,
        firstOutputMs: event.firstOutputMs,
        errorCategory: event.errorCategory,
      });
      const key = providerCircuitKey(event);
      if (event.outcome === "success") profileCircuits.recordSuccess(key);
      else if (event.outcome === "error") {
        profileCircuits.recordFailure(key, {
          category: event.errorCategory ?? "provider",
        });
      }
      if (event.locality === "cloud") {
        const providers = settingsManager.get("voiceProviders");
        const consent = event.kind === "stt"
          ? providers.allowCloudMicrophoneAudio
          : providers.allowCloudAssistantText;
        const transmitted = event.kind === "stt"
          ? (event.usage?.bytesSent ?? 0) > 0
          : (event.usage?.characters ?? 0) > 0;
        if (transmitted && !consent) {
          voiceDiagnostics.recordAnomaly("privacy");
          voiceRollout.record(
            "credential-privacy",
            `${event.kind} cloud usage observed without active leg consent`,
          );
        }
      }
      if ((event.lateOutputCount ?? 0) > 0) {
        voiceRollout.record(
          "post-cancel-output",
          `${event.kind} provider emitted output after cancellation`,
        );
      }
    };
    const localWhisperProvider = new LocalWhisperBatchAdapter(nativeWhisper, {
      onTelemetry: (event: {
        providerId: string;
        outcome: string;
        elapsedMs: number;
        firstOutputMs?: number;
      }) => {
        recordProviderTelemetry(event);
        console.log(
          `[VOICE:provider] id=${event.providerId} operation=stt outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"}`,
        );
      },
    });
    const resolveOpenAiProfile = () => {
      const profileId = settingsManager.get("voiceProviders").cloudSttProfileId;
      if (!profileId) return null;
      const profile = voiceProviderService
        .listProfiles()
        .find(
          (candidate: { profileId: string; providerId: string; kinds: string[] }) =>
            candidate.profileId === profileId &&
            candidate.providerId === "openai" &&
            candidate.kinds.includes("stt"),
        );
      if (!profile) return null;
      return {
        profileId,
        apiKey: voiceProviderService.resolveCredential(profileId),
        validationStatus: profile.validationStatus,
        endpoint: profile.endpoint,
      };
    };
    const openAiRealtimeSttProvider = new OpenAiRealtimeSttAdapter({
      resolveProfile: resolveOpenAiProfile,
      hasMicrophoneConsent: () =>
        settingsManager.get("voiceFeatureFlags").cloudStt === true &&
        settingsManager.get("voiceProviders").allowCloudMicrophoneAudio === true,
      onTelemetry: (event: {
        providerId: string;
        outcome: string;
        elapsedMs: number;
        firstOutputMs?: number;
        usage?: { audioInputMs?: number; bytesSent?: number; bytesReceived?: number };
      }) => {
        recordProviderTelemetry(event);
        console.log(
          `[VOICE:provider] id=${event.providerId} operation=stt locality=cloud outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"} audioMs=${event.usage?.audioInputMs ?? 0} bytesSent=${event.usage?.bytesSent ?? 0} bytesReceived=${event.usage?.bytesReceived ?? 0}`,
        );
      },
    });
    const unregisterOpenAiValidator = voiceProviderService.registerValidator(
      "openai",
      validateOpenAiRealtimeCredential,
    );
    const unregisterGeminiValidator = voiceProviderService.registerValidator(
      GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID,
      validateGeminiTtsCredential,
    );
    const unregisterNvidiaValidator = voiceProviderService.registerValidator(
      "nvidia",
      validateNvidiaCredential,
    );
    const resolveNvidiaProfile = () => {
      const profileId = settingsManager.get("llmProviders").nvidiaProfileId;
      if (!profileId) return null;
      const profile = voiceProviderService.listProfiles().find(
        (candidate: { profileId: string; providerId: string; kinds: string[] }) =>
          candidate.profileId === profileId && candidate.providerId === "nvidia" &&
          candidate.kinds.includes("llm"),
      );
      if (!profile) return null;
      return {
        apiKey: voiceProviderService.resolveCredential(profileId),
        endpoint: profile.endpoint,
      };
    };
    const nvidiaAdapter = new NvidiaChatAdapter({
      resolveProfile: resolveNvidiaProfile,
      defaultModel: () => settingsManager.get("llmProviders").defaultNvidiaModel,
      onTelemetry: (event: {
        model: string;
        operation: string;
        outcome: string;
        elapsedMs: number;
        firstOutputMs?: number;
        errorCategory?: string;
        usage?: { inputTokens?: number; outputTokens?: number };
      }) => {
        console.log(
          `[VOICE:llm] provider=nvidia model=${event.model} operation=${event.operation} outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"}`,
        );
        audit.voice("llm.provider", {
          providerId: "nvidia",
          model: event.model,
          operation: event.operation,
          outcome: event.outcome,
          elapsedMs: event.elapsedMs,
          firstOutputMs: event.firstOutputMs,
          errorCategory: event.errorCategory,
          inputTokens: event.usage?.inputTokens,
          outputTokens: event.usage?.outputTokens,
        });
      },
    });
    const nvidiaVoiceBrain = new NvidiaConversationBrain({
      provider: nvidiaAdapter,
      getSettings: () => settingsManager.get("llmProviders"),
      system: voiceSystemWithRules,
    });
    const voiceBrain = new HybridVoiceBrain({
      claude: claudeVoiceBrain,
      nvidia: nvidiaVoiceBrain,
      getSettings: () => settingsManager.get("llmProviders"),
      nvidiaReady: () => {
        const profileId = settingsManager.get("llmProviders").nvidiaProfileId;
        return !!profileId && voiceProviderService.listProfiles().some(
          (profile: { profileId: string; providerId: string; kinds: string[]; validationStatus: string }) =>
            profile.profileId === profileId && profile.providerId === "nvidia" &&
            profile.kinds.includes("llm") && profile.validationStatus === "valid",
        );
      },
      onRoute: (event: { provider: string; reason: string; outcome?: string; errorCategory?: string }) => {
        console.log(`[VOICE:llm-route] provider=${event.provider} outcome=${event.outcome ?? "selected"} reason=${event.reason}`);
        audit.voice("llm.route", event);
      },
    });
    const resolveOpenAiTtsProfile = () => {
      const profileId = settingsManager.get("voiceProviders").cloudTtsProfileId;
      if (!profileId) return null;
      const profile = voiceProviderService
        .listProfiles()
        .find(
          (candidate: { profileId: string; providerId: string; kinds: string[] }) =>
            candidate.profileId === profileId &&
            candidate.providerId === "openai" &&
            candidate.kinds.includes("tts"),
        );
      if (!profile) return null;
      return {
        profileId,
        apiKey: voiceProviderService.resolveCredential(profileId),
        validationStatus: profile.validationStatus,
        endpoint: profile.endpoint,
        configurationRevision: profile.credentialRevision,
      };
    };
    const openAiStreamingTtsProvider = new OpenAiStreamingTtsAdapter({
      resolveProfile: resolveOpenAiTtsProfile,
      hasAssistantTextConsent: () =>
        settingsManager.get("voiceFeatureFlags").cloudTts === true &&
        settingsManager.get("voiceProviders").allowCloudAssistantText === true,
      onTelemetry: (event: {
        providerId: string;
        outcome: string;
        elapsedMs: number;
        firstOutputMs?: number;
        usage?: { audioOutputMs?: number; characters?: number; bytesReceived?: number };
        }) => {
          recordProviderTelemetry(event);
          console.log(
            `[VOICE:provider] id=${event.providerId} operation=tts locality=cloud outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"} audioMs=${event.usage?.audioOutputMs ?? 0} characters=${event.usage?.characters ?? 0} bytesReceived=${event.usage?.bytesReceived ?? 0}`,
          );
        },
    });
    const resolveGeminiTtsProfile = () => {
      const profileId = settingsManager.get("voiceProviders").cloudTtsProfileId;
      if (!profileId) return null;
      const profile = voiceProviderService
        .listProfiles()
        .find(
          (candidate: { profileId: string; providerId: string; kinds: string[] }) =>
            candidate.profileId === profileId &&
            candidate.providerId === GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID &&
            candidate.kinds.includes("tts"),
        );
      if (!profile) return null;
      return {
        profileId,
        apiKey: voiceProviderService.resolveCredential(profileId),
        validationStatus: profile.validationStatus,
        endpoint: profile.endpoint,
        configurationRevision: profile.credentialRevision,
      };
    };
    const geminiStreamingTtsProvider = new GeminiStreamingTtsAdapter({
      resolveProfile: resolveGeminiTtsProfile,
      hasAssistantTextConsent: () =>
        settingsManager.get("voiceFeatureFlags").cloudTts === true &&
        settingsManager.get("voiceProviders").allowCloudAssistantText === true,
      onTelemetry: (event: {
        providerId: string;
        outcome: string;
        elapsedMs: number;
        firstOutputMs?: number;
        usage?: { audioOutputMs?: number; characters?: number; bytesReceived?: number };
      }) => {
        recordProviderTelemetry(event);
        console.log(
          `[VOICE:provider] id=${event.providerId} operation=tts locality=cloud outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"} audioMs=${event.usage?.audioOutputMs ?? 0} characters=${event.usage?.characters ?? 0} bytesReceived=${event.usage?.bytesReceived ?? 0}`,
        );
      },
    });
    const cloudVoiceCatalog = new VoiceCatalogCache();
    const notifiedInvalidCloudVoices = new Set<string>();
    const localKokoroProvider = new LocalKokoroAdapter(
      {
        synthesizeLocal,
        createSpeechStream,
        warmup: prepareLocalTts,
      },
      {
        defaultVoice: DEFAULT_VOICE,
        onTelemetry: (event: {
          providerId: string;
          outcome: string;
          elapsedMs: number;
          firstOutputMs?: number;
        }) => {
          recordProviderTelemetry(event);
          console.log(
            `[VOICE:provider] id=${event.providerId} operation=tts outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"}`,
          );
        },
      },
    );
    const framedWhisperWorker = new FramedWhisperWorker({
      scriptPath: whisperScript,
      model: "base.en",
      cwd: voiceDir,
    });
    const localStreamingWhisperProvider = new LocalWhisperStreamingAdapter(
      framedWhisperWorker,
      {
        onTelemetry: (event: {
          providerId: string;
          outcome: string;
          elapsedMs: number;
          firstOutputMs?: number;
        }) => {
          recordProviderTelemetry(event);
          console.log(
            `[VOICE:provider] id=${event.providerId} operation=stt outcome=${event.outcome} elapsedMs=${event.elapsedMs} firstOutputMs=${event.firstOutputMs ?? "-"}`,
          );
        },
      },
    );
    providerRegistry.register(localWhisperProvider);
    providerRegistry.register(localStreamingWhisperProvider);
    providerRegistry.register(openAiRealtimeSttProvider);
    providerRegistry.register(localKokoroProvider);
    providerRegistry.register(openAiStreamingTtsProvider);
    providerRegistry.register(geminiStreamingTtsProvider);
    const credentialProviderIdForRuntime = (providerId: string): string | null => {
      if (
        providerId === OPENAI_REALTIME_STT_PROVIDER_ID ||
        providerId === OPENAI_STREAMING_TTS_PROVIDER_ID
      ) {
        return "openai";
      }
      if (providerId === GEMINI_STREAMING_TTS_PROVIDER_ID)
        return GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID;
      return null;
    };
    const isCloudTtsProvider = (providerId: string): boolean =>
      providerId === OPENAI_STREAMING_TTS_PROVIDER_ID ||
      providerId === GEMINI_STREAMING_TTS_PROVIDER_ID;
    const cloudTtsConfiguration = (providerId: string) => {
      if (providerId === OPENAI_STREAMING_TTS_PROVIDER_ID) {
        return {
          profile: resolveOpenAiTtsProfile(),
          voices: OPENAI_TTS_VOICES,
          defaultVoice: OPENAI_TTS_DEFAULT_VOICE,
        };
      }
      if (providerId === GEMINI_STREAMING_TTS_PROVIDER_ID) {
        return {
          profile: resolveGeminiTtsProfile(),
          voices: GEMINI_TTS_VOICES,
          defaultVoice: GEMINI_TTS_DEFAULT_VOICE,
        };
      }
      return null;
    };
    const selectedCloudTtsProfile = () => {
      const profileId = settingsManager.get("voiceProviders").cloudTtsProfileId;
      if (!profileId) return null;
      return voiceProviderService.listProfiles().find(
        (candidate: { profileId: string; providerId: string; kinds: string[] }) =>
          candidate.profileId === profileId &&
          candidate.kinds.includes("tts") &&
          (candidate.providerId === "openai" ||
            candidate.providerId === GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID),
      ) ?? null;
    };

    // Per-turn model tier: cheap lookups → haiku, synthesis/cross-checking → sonnet.
    const { pickVoiceModel } = require("./agent/voice/intents");
    const { routeWakeTranscript } = require("./agent/voice/wake-route");

    // outOfBand=true for replies that didn't run the renderer mic flow (the
    // text-drive / Testing tab). The notch controller is idle then, so it must
    // be told to speak anyway rather than treat it as a post-cancel stray.
    // The brain prefixes replies with [tone:X]; map it to a speed nudge around
    // the user's base speed so delivery matches the feeling. Tag is stripped
    // before synthesis so it's never spoken.
    const TONE_DELTA: Record<string, number> = {
      excited: 0.12,
      warm: 0.0,
      neutral: 0.0,
      calm: -0.12,
      serious: -0.18,
    };
    const parseTone = (t: string): { text: string; tone?: string } => {
      const m = t.match(/^\s*\[tone:\s*([a-z]+)\s*\]\s*/i);
      return m
        ? { text: t.slice(m[0].length), tone: m[1].toLowerCase() }
        : { text: t };
    };
    const stripVoicePerformanceTags = (text: string): string =>
      prepareVoicePerformanceText(text, {
        preserveGeminiAudioTags: false,
        maxAudioTags: 0,
      }).text;

    // ─── Streamed speech turns ────────────────────────────────────────────
    // Monotonic turn id shared by streamed turns AND one-shot speech, so the
    // renderer queue can always tell "newer turn" from "stale chunk".
    const turnTracker = new VoiceTurnTracker();
    const generationQuarantine = new GenerationQuarantine({
      currentGeneration: () => turnTracker.currentGeneration(),
      onQuarantine: ({ capturedGeneration, currentGeneration, source }) => {
        voiceDiagnostics.recordAnomaly("post-cancel");
        voiceRollout.record(
          "post-cancel-output",
          `quarantined late output from ${source}`,
        );
        console.warn(
          `[VOICE:quarantine] source=${source} capturedGeneration=${capturedGeneration} currentGeneration=${currentGeneration}`,
        );
      },
    });
    const captureStreams = new Map<string, any>();
    let pendingInputTraceId: string | undefined;
    let activeVoiceContext: VoiceTurnContext | undefined;
    let activeProviderSttAbort: AbortController | null = null;
    let activeProviderSttId: string | null = null;
    let activeProviderTtsAbort: AbortController | null = null;
    let activeUnifiedTtsProviderId: string | null = null;
    let activeUnifiedSpeechAbort: (() => void) | null = null;
    const beginInputTrace = (traceId: string = randomUUID()) => {
      pendingInputTraceId = traceId;
    };
    const nextTurnContext = (): VoiceTurnContext => {
      const context = turnTracker.start(
        settingsManager.get("voiceSessionId") ?? "voice-local",
        pendingInputTraceId,
      );
      pendingInputTraceId = undefined;
      activeVoiceContext = context;
      return context;
    };
    const logVoiceLatency = (
      context: VoiceTurnContext,
      stage: string,
      elapsedMs: number,
    ) => {
      voiceDiagnostics.recordSpan(context, stage, elapsedMs);
      const sloLimit =
        stage === "stt-first-partial"
          ? 1_500
          : stage === "llm-first-delta"
            ? 3_000
            : stage.includes("speech") || stage === "first-audible"
              ? 2_500
              : Number.POSITIVE_INFINITY;
      if (elapsedMs > sloLimit) {
        voiceRollout.record(
          "slo-regression",
          `${stage} exceeded ${sloLimit}ms`,
        );
      }
      console.log(
        `[VOICE:latency] trace=${context.traceId} session=${context.sessionId} turn=${context.turnId} generation=${context.generation} stage=${stage} elapsedMs=${Math.max(0, Math.round(elapsedMs))}`,
      );
      audit.voice("latency.stage", {
        traceId: context.traceId,
        sessionId: context.sessionId,
        turnId: context.turnId,
        generation: context.generation,
        stage,
        elapsedMs: Math.max(0, Math.round(elapsedMs)),
      });
    };
    const stopVoiceOutput = (reason: string, preserveCapture = false) => {
      const traceId = pendingInputTraceId ?? activeVoiceContext?.traceId ?? "none";
      if (activeVoiceContext) {
        voiceDiagnostics.recordCancellation(activeVoiceContext, reason);
      }
      // Mute/flush crosses IPC before provider cleanup. Generation is then
      // invalidated synchronously so late async output cannot become audible.
      notchWindow.safeSend(IPC.VOICE_STOP_SPEAKING, {
        preserveCapture,
        reason,
      });
      const generation = turnTracker.interrupt();
      for (const stream of captureStreams.values()) stream.cancel();
      captureStreams.clear();
      activeProviderSttAbort?.abort(reason);
      activeProviderSttAbort = null;
      activeProviderSttId = null;
      activeProviderTtsAbort?.abort(reason);
      activeProviderTtsAbort = null;
      activeUnifiedTtsProviderId = null;
      activeUnifiedSpeechAbort?.();
      activeUnifiedSpeechAbort = null;
      pendingInputTraceId = undefined;
      console.log(
        `[VOICE:latency] trace=${traceId} stage=abort reason=${reason} generation=${generation}`,
      );
      audit.voice("turn.cancelled", { traceId, reason, generation });
    };
    const orchestrationEnabled = () =>
      settingsManager.get("voiceFeatureFlags").eventOrchestration === true;
    const streamingSttEnabled = () => {
      const flags = settingsManager.get("voiceFeatureFlags");
      return flags.audioWorkletCapture === true && flags.streamingStt === true;
    };
    let streamingWarmRecovery: Promise<void> | null = null;
    let streamingWarmRetry: ReturnType<typeof setTimeout> | null = null;
    const ensureStreamingSttWarm = (
      reason: string,
      attempt = 0,
    ): Promise<void> => {
      if (!streamingSttEnabled()) return Promise.resolve();
      if (streamingWarmRecovery) return streamingWarmRecovery;
      const startedAtMs = Date.now();
      const recovery = providerRegistry
        .warmup(streamingWhisperProviderId)
        .then(() => {
          if (streamingWarmRetry) clearTimeout(streamingWarmRetry);
          streamingWarmRetry = null;
          audit.voice("stt.streaming_ready", {
            providerId: streamingWhisperProviderId,
            reason,
            attempt,
            elapsedMs: Date.now() - startedAtMs,
          });
        })
        .catch((error: unknown) => {
          audit.voice("stt.streaming_unavailable", {
            providerId: streamingWhisperProviderId,
            reason,
            attempt,
            category: (error as { category?: string }).category ?? "warmup",
          });
          if (attempt < 3 && streamingSttEnabled() && !streamingWarmRetry) {
            const delays = [2_000, 5_000, 15_000];
            streamingWarmRetry = setTimeout(() => {
              streamingWarmRetry = null;
              void ensureStreamingSttWarm("bounded-retry", attempt + 1).catch(
                () => {},
              );
            }, delays[attempt] ?? 15_000);
            streamingWarmRetry.unref?.();
          }
          throw error;
        })
        .finally(() => {
          if (streamingWarmRecovery === recovery) streamingWarmRecovery = null;
        });
      streamingWarmRecovery = recovery;
      return recovery;
    };
    const cloudSttEligible = () => {
      const flags = settingsManager.get("voiceFeatureFlags");
      const providers = settingsManager.get("voiceProviders");
      return (
        flags.audioWorkletCapture === true &&
        flags.cloudStt === true &&
        providers.sttPreference !== "local" &&
        providers.allowCloudMicrophoneAudio === true &&
        !!providers.cloudSttProfileId &&
        resolveOpenAiProfile()?.validationStatus === "valid"
      );
    };
    const unifiedSpeakerEnabled = () =>
      settingsManager.get("voiceFeatureFlags").unifiedSpeaker === true;
    const cloudTtsEligible = () => {
      const flags = settingsManager.get("voiceFeatureFlags");
      const providers = settingsManager.get("voiceProviders");
      const profile = selectedCloudTtsProfile();
      return (
        flags.unifiedSpeaker === true &&
        flags.cloudTts === true &&
        providers.ttsPreference !== "local" &&
        providers.allowCloudAssistantText === true &&
        !!providers.cloudTtsProfileId &&
        profile?.validationStatus === "valid"
      );
    };
    const currentDeviceLoad = () => {
      const cpuCount = Math.max(1, os.cpus().length);
      const cpu = Math.max(0, Math.min(1, os.loadavg()[0] / cpuCount));
      const memory = os.totalmem() > 0 ? 1 - os.freemem() / os.totalmem() : 0;
      return Math.max(cpu, Math.max(0, Math.min(1, memory)) * 0.5);
    };
    const selectVoiceProvider = (
      kind: "stt" | "tts",
      context: VoiceTurnContext,
      requireStreaming: boolean,
    ) => {
      const flags = settingsManager.get("voiceFeatureFlags");
      const providers = settingsManager.get("voiceProviders");
      const configuredPreference = kind === "stt"
        ? providers.sttPreference
        : providers.ttsPreference;
      const preference =
        configuredPreference === "auto" && !flags.autoProviderSelection
          ? "local"
          : configuredPreference;
      const profiles = voiceProviderService.listProfiles();
      const candidates = providerRegistry
        .list()
        .filter((snapshot: { kind: string }) => snapshot.kind === kind)
        .map((snapshot: any) => {
          const locality = snapshot.capabilities.locality as "local" | "cloud";
          const profileId = kind === "stt"
            ? providers.cloudSttProfileId
            : providers.cloudTtsProfileId;
          const credentialProviderId = credentialProviderIdForRuntime(
            snapshot.providerId,
          );
          const profile = locality === "cloud"
            ? profiles.find(
                (candidate: {
                  profileId: string;
                  providerId: string;
                  kinds: string[];
                }) =>
                  candidate.profileId === profileId &&
                  candidate.providerId === credentialProviderId &&
                  candidate.kinds.includes(kind),
              )
            : undefined;
          const circuitProfileId = locality === "cloud"
            ? `${profileId ?? "unconfigured"}@${profile?.credentialRevision ?? 0}`
            : "local";
          const profileCircuit = profileCircuits.snapshot({
            providerId: snapshot.providerId,
            profileId: circuitProfileId,
            kind,
          });
          const stats = voiceDiagnostics.providerStats(snapshot.providerId);
          const cloudFlag = kind === "stt" ? flags.cloudStt : flags.cloudTts;
          const consent = kind === "stt"
            ? providers.allowCloudMicrophoneAudio
            : providers.allowCloudAssistantText;
          return {
            providerId: snapshot.providerId,
            profileId: circuitProfileId,
            capabilities: snapshot.capabilities,
            runtimeState: snapshot.runtimeState,
            circuitState:
              snapshot.circuitState === "closed"
                ? profileCircuit.state
                : snapshot.circuitState,
            healthState:
              locality === "local"
                ? snapshot.lastHealth?.state
                : !profile || profile.validationStatus === "invalid"
                  ? "authentication-required"
                  : profile.validationStatus === "valid"
                    ? "healthy"
                    : "degraded",
            credentialValid: locality === "local" || profile?.validationStatus === "valid",
            policyAllowed: locality === "local" || cloudFlag === true,
            dataClassConsented: locality === "local" || consent === true,
            offlineAvailable:
              locality === "local" && snapshot.runtimeState !== "not-installed",
            recentLatencyMs: stats.recentLatencyMs,
            recentErrorRate: stats.recentErrorRate,
            estimatedCostMicros: stats.estimatedCostMicros,
          };
        });
      const selection = voiceProviderSelector.select({
        sessionId:
          kind === "stt" ? `${context.sessionId}:${context.traceId}` : context.sessionId,
        turnId: context.turnId,
        generation: context.generation,
        kind,
        preference,
        language: providers.preferredLanguage,
        requireStreaming,
        requireCancellation: true,
        networkOnline: net.isOnline(),
        deviceLoad: currentDeviceLoad(),
        allowAutomaticLocalFallback: providers.allowAutomaticLocalFallback,
        allowAutomaticCloudFallback: providers.allowAutomaticCloudFallback,
        candidates,
      });
      const configuredCloudTtsProviderId =
        kind === "tts" && selectedCloudTtsProfile()?.providerId ===
          GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID
          ? GEMINI_STREAMING_TTS_PROVIDER_ID
          : OPENAI_STREAMING_TTS_PROVIDER_ID;
      const preferredProviderId =
        preference === "local"
          ? kind === "stt"
            ? providers.localSttId
            : providers.localTtsId
          : preference === "cloud"
            ? kind === "stt"
              ? OPENAI_REALTIME_STT_PROVIDER_ID
              : configuredCloudTtsProviderId
            : undefined;
      const preferredDenied = preferredProviderId
        ? selection.candidates.find(
            (score: any) =>
              score.providerId === preferredProviderId && score.eligible === false,
          )
        : undefined;
      const fallbackReason =
        selection.locality !== preference && preferredDenied
          ? preferredDenied.reasons[preferredDenied.reasons.length - 1]
          : undefined;
      voiceDiagnostics.recordSelection({
        kind,
        providerId: selection.providerId,
        locality: selection.locality,
        traceId: context.traceId,
        turnId: context.turnId,
        reason: selection.reason,
        fallbackReason,
      });
      audit.voice("provider.selected", {
        traceId: context.traceId,
        turnId: context.turnId,
        generation: context.generation,
        kind,
        providerId: selection.providerId,
        locality: selection.locality,
        pinned: selection.pinned,
        fallbackReason,
      });
      const selectionLog =
        `[VOICE:selector] trace=${context.traceId} leg=${kind} ` +
        `selected=${selection.providerId} locality=${selection.locality} ` +
        `pinned=${selection.pinned}`;
      if (fallbackReason) {
        console.warn(`${selectionLog} fallback=${fallbackReason}`);
      } else if (!selection.pinned) {
        console.log(`${selectionLog} reason=${selection.reason}`);
      }
      return selection;
    };
    const selectedRealtimeSttProviderId = (traceId: string): string | null => {
      if (!streamingSttEnabled()) return null;
      const context: VoiceTurnContext = {
        traceId,
        sessionId: settingsManager.get("voiceSessionId") ?? "voice-local",
        turnId: activeVoiceContext?.turnId ?? 0,
        generation: turnTracker.currentGeneration(),
        turnStartedAtMs: Date.now(),
      };
      try {
        return selectVoiceProvider("stt", context, true).providerId;
      } catch (error) {
        console.warn(
          `[VOICE:selector] trace=${traceId} leg=stt streaming unavailable; bounded batch fallback armed; recovery scheduled category=${(error as { code?: string }).code ?? "selection"}`,
        );
        void ensureStreamingSttWarm("capture-selection").catch(() => {});
        return null;
      }
    };
    const selectedTtsProviderId = (context: VoiceTurnContext): string => {
      try {
        return selectVoiceProvider("tts", context, true).providerId;
      } catch (error) {
        const localId = settingsManager.get("voiceProviders").localTtsId;
        voiceDiagnostics.recordSelection({
          kind: "tts",
          providerId: localId,
          locality: "local",
          traceId: context.traceId,
          turnId: context.turnId,
          reason: "selector failed closed; emergency local provider",
          fallbackReason: (error as { code?: string }).code ?? "selection",
        });
        return localId;
      }
    };
    const conversationManager = new ConversationManager({
      sessionId: settingsManager.get("voiceSessionId") ?? "voice-local",
      onStateChanged: (snapshot: any) => {
        lastVoiceV3ShadowSnapshot = {
          state: snapshot.state,
          traceId: snapshot.traceId,
          sessionId: snapshot.sessionId,
          turnId: snapshot.turnId,
          generation: snapshot.generation,
          enteredAtMs: snapshot.enteredAtMs,
        };
        if (voiceV3ShadowRuntime) {
          void voiceV3ShadowRuntime
            .observe(lastVoiceV3ShadowSnapshot)
            .catch((error: unknown) => {
              audit.appError("V3 voice shadow observation failed", {
                category:
                  error instanceof Error ? error.name : "unknown_error",
              });
            });
        }
        voiceDiagnostics.recordState({
          traceId: snapshot.traceId,
          sessionId: snapshot.sessionId,
          turnId: snapshot.turnId,
          generation: snapshot.generation,
          state: snapshot.state,
        });
        audit.voice("state.changed", {
          traceId: snapshot.traceId,
          sessionId: snapshot.sessionId,
          turnId: snapshot.turnId,
          generation: snapshot.generation,
          state: snapshot.state,
        });
        if (orchestrationEnabled()) notchWindow.safeSend(IPC.VOICE_STATE, snapshot);
      },
      onFlushPlayback: (request: {
        preserveCapture: boolean;
        reason: string;
      }) => notchWindow.safeSend(IPC.VOICE_STOP_SPEAKING, request),
      onStateViolation: (snapshot: { invalidTransitionCount: number }, kind: string) => {
        voiceDiagnostics.recordAnomaly("state");
        voiceRollout.record("state-violation", `invalid transition: ${kind}`);
        console.warn(
          `[VOICE:state] violation event=${kind} count=${snapshot.invalidTransitionCount}`,
        );
      },
    });
    const voiceToolRegistry = buildVoiceToolRegistry();
    const voiceToolPolicyContext = () => {
      const flags = settingsManager.get("voiceFeatureFlags");
      const sessionId = settingsManager.get("voiceSessionId") ?? "voice-local";
      const profileRevision = createHash("sha256")
        .update(
          JSON.stringify({
            sessionId,
            structuredTools: flags.structuredTools,
            providers: settingsManager.get("voiceProviders"),
          }),
        )
        .digest("hex")
        .slice(0, 16);
      return {
        principalId: "local-owner",
        sessionId,
        turnId:
          conversationManager.getSnapshot().turnId ||
          activeVoiceContext?.turnId ||
          0,
        generation: turnTracker.currentGeneration(),
        profileRevision,
        connectorEnabled: true,
        allowExternalReads: true,
        allowSensitiveReads: false,
        allowVoiceWrites: flags.structuredTools === true,
        allowDestructive: false,
        visualReviewSatisfied: false,
      };
    };
    const voiceToolRouter = new AuthorizedToolRouter({
      registry: voiceToolRegistry,
      context: voiceToolPolicyContext,
      audit: (event: {
        kind: string;
        requestId?: string;
        toolName?: string;
        invocationHash?: string;
        reason?: string;
      }) => {
        if (
          event.kind === "denied" &&
          /replay|token|binding|expired|mutation|wrong/i.test(event.reason ?? "")
        ) {
          voiceDiagnostics.recordAnomaly("permission");
          voiceRollout.record(
            "permission-anomaly",
            `bound permission rejected: ${event.reason ?? "denied"}`,
          );
        }
        console.log(
          `[VOICE:tool] kind=${event.kind} request=${event.requestId ?? "none"} tool=${event.toolName ?? "none"} invocation=${event.invocationHash?.slice(0, 16) ?? "none"} reason=${event.reason ?? "none"}`,
        );
      },
    });
    hookHttpServer.setVoiceToolAuthorizationHandler(
      voiceToken,
      (event: {
        hookEventName: "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
        toolName: string;
        toolInput: Record<string, unknown>;
        toolUseId?: string;
        sessionId?: string;
      }) => voiceToolRouter.authorizeHook(event),
    );
    const providerContext = (traceId: string): VoiceTurnContext => {
      const snapshot = conversationManager.getSnapshot();
      return {
        traceId,
        sessionId: settingsManager.get("voiceSessionId") ?? "voice-local",
        turnId: snapshot.turnId || activeVoiceContext?.turnId || 0,
        generation: turnTracker.currentGeneration(),
        turnStartedAtMs: Date.now(),
      };
    };
    const interruptActiveVoice = (
      reason: string,
      options: { preserveCapture?: boolean } = {},
    ) => {
      const preserveCapture = options.preserveCapture === true;
      stopVoiceOutput(reason, preserveCapture);
      voiceToolRouter.invalidateActive(reason);
      if (orchestrationEnabled()) {
        void conversationManager
          .interrupt(reason, { preserveCapture })
          .then(() => conversationManager.cancel(reason));
      }
      voiceBrain.abort();
    };
    const maintenanceContext = (): VoiceTurnContext => ({
      traceId: randomUUID(),
      sessionId: settingsManager.get("voiceSessionId") ?? "voice-local",
      turnId: 0,
      generation: turnTracker.currentGeneration(),
      turnStartedAtMs: Date.now(),
    });
    const selectedProviders = () => settingsManager.get("voiceProviders");
    const selectedKokoro = () =>
      providerRegistry.getTts(selectedProviders().localTtsId) as {
        createTextStream: typeof createSpeechStream;
        synthesizeBatch(
          input: {
            context: VoiceTurnContext;
            segmentId: string;
            text: string;
            voiceId: string;
            speed: number;
          },
          signal: AbortSignal,
        ): Promise<{ audio: Buffer; mime: string }>;
      };
    const synthesizeProviderBatch = async (
      text: string,
      voice: string,
      speed: number,
      context: VoiceTurnContext,
      cancellable: boolean,
    ): Promise<{ audio: Buffer; mime: string }> => {
      if (!orchestrationEnabled()) return synthesizeLocal(text, voice, speed);
      const controller = new AbortController();
      if (cancellable) {
        activeProviderTtsAbort?.abort("superseded");
        activeProviderTtsAbort = controller;
      }
      const providerId = selectedProviders().localTtsId;
      return selectedKokoro()
        .synthesizeBatch(
          {
            context,
            segmentId: `batch-${context.turnId}`,
            text,
            voiceId: voice,
            speed,
          },
          controller.signal,
        )
        .then((result: { audio: Buffer; mime: string }) => {
          providerRegistry.reportSuccess(providerId);
          return result;
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted)
            providerRegistry.reportFailure(providerId, error);
          throw error;
        })
        .finally(() => {
          if (activeProviderTtsAbort === controller)
            activeProviderTtsAbort = null;
        });
    };
    const transcribeProviderPcm = async (
      pcm: Float32Array,
      traceId: string,
    ): Promise<string> => {
      if (!orchestrationEnabled()) return nativeWhisper.transcribe(pcm);
      activeProviderSttAbort?.abort("superseded");
      const controller = new AbortController();
      activeProviderSttAbort = controller;
      activeProviderSttId = selectedProviders().localSttId;
      const context = providerContext(traceId);
      const bytes = new Uint8Array(
        pcm.buffer,
        pcm.byteOffset,
        pcm.byteLength,
      );
      async function* frames() {
        yield {
          sequence: 0,
          timestampMs: 0,
          durationMs: (pcm.length / 16_000) * 1000,
          sampleRate: 16_000,
          channels: 1,
          encoding: "pcm_f32le" as const,
          data: bytes,
        };
      }
      let transcript = "";
      try {
        for await (const event of providerRegistry.startStt(
          selectedProviders().localSttId,
          {
            context,
            language: selectedProviders().preferredLanguage,
            frames: frames(),
          },
          controller.signal,
        )) {
          if (event.type === "final") transcript = event.transcript;
        }
        return transcript;
      } finally {
        if (activeProviderSttAbort === controller)
          activeProviderSttAbort = null;
        if (activeProviderSttAbort === null) activeProviderSttId = null;
      }
    };
    const streamingWhisperProviderId =
      localStreamingWhisperProvider.capabilities.id;
    const runStreamingTranscription = async (
      traceId: string,
      frames: InstanceType<typeof LiveVoiceFrameStream>,
      controller: AbortController,
      providerId: string,
    ): Promise<string> => {
      activeProviderSttAbort?.abort("superseded");
      activeProviderSttAbort = controller;
      activeProviderSttId = providerId;
      const context = providerContext(traceId);
      let finalTranscript: string | undefined;
      let firstPartialAtMs = 0;
      const remote = providerId === OPENAI_REALTIME_STT_PROVIDER_ID;
      if (remote) {
        notchWindow.safeSend(IPC.VOICE_REMOTE_AUDIO_STATE, {
          active: true,
          providerId,
          traceId,
        });
      }
      try {
        for await (const event of providerRegistry.startStt(
          providerId,
          {
            context,
            language: selectedProviders().preferredLanguage,
            frames,
          },
          controller.signal,
        )) {
          if (
            event.type !== "partial" &&
            event.type !== "stable" &&
            event.type !== "revision" &&
            event.type !== "final"
          ) {
            continue;
          }
          if (!firstPartialAtMs && event.type !== "final") {
            firstPartialAtMs = Date.now();
            logVoiceLatency(
              context,
              "stt-first-partial",
              firstPartialAtMs - context.turnStartedAtMs,
            );
          }
          const transcript = event.transcript.trim();
          notchWindow.safeSend(IPC.VOICE_STT_ENDPOINT_HINT, {
            traceId,
            stability: event.stability ?? (event.type === "final" ? 1 : 0.5),
            incompletePhrase:
              transcript.length > 0 && !/[.!?]["')\]]?$/.test(transcript),
            revision: event.type === "revision",
          });
          if (event.type === "final") finalTranscript = transcript;
        }
        if (finalTranscript === undefined)
          throw new Error("streaming Whisper completed without final");
        return finalTranscript;
      } finally {
        if (remote) {
          notchWindow.safeSend(IPC.VOICE_REMOTE_AUDIO_STATE, {
            active: false,
            providerId,
            traceId,
          });
        }
        if (activeProviderSttAbort === controller)
          activeProviderSttAbort = null;
        if (activeProviderSttAbort === null) activeProviderSttId = null;
      }
    };
    const startupHealthContext = maintenanceContext();
    void Promise.all([
      providerRegistry.checkHealth(
        selectedProviders().localSttId,
        startupHealthContext,
        new AbortController().signal,
      ),
      providerRegistry.checkHealth(
        selectedProviders().localTtsId,
        startupHealthContext,
        new AbortController().signal,
      ),
      providerRegistry.checkHealth(
        streamingWhisperProviderId,
        startupHealthContext,
        new AbortController().signal,
      ),
      providerRegistry.checkHealth(
        OPENAI_REALTIME_STT_PROVIDER_ID,
        startupHealthContext,
        new AbortController().signal,
      ),
      providerRegistry.checkHealth(
        OPENAI_STREAMING_TTS_PROVIDER_ID,
        startupHealthContext,
        new AbortController().signal,
      ),
      providerRegistry.checkHealth(
        GEMINI_STREAMING_TTS_PROVIDER_ID,
        startupHealthContext,
        new AbortController().signal,
      ),
    ]).catch((error: unknown) =>
      console.log("[VOICE:provider] startup health failed:", String(error)),
    );
    const providerProbesInFlight = new Set<string>();
    const probeRecoverableProviderCircuits = () => {
      const state = conversationManager.getSnapshot().state;
      // Hands-free mode normally returns directly to listening after playback,
      // so requiring a fully idle window can strand a cooled-down cloud
      // circuit forever. Health probes carry no microphone audio or assistant
      // transcript and are safe while idle/listening/interrupted, but never
      // overlap thinking, tool execution, or speech playback.
      if (!canRunProviderRecoveryProbe(state)) return;
      for (const circuit of profileCircuits.list()) {
        const probeId = `${circuit.kind}:${circuit.providerId}:${circuit.profileId}`;
        if (providerProbesInFlight.has(probeId)) continue;
        if (!profileCircuits.beginProbe(circuit, false)) continue;
        providerProbesInFlight.add(probeId);
        const controller = new AbortController();
        void providerRegistry
          .checkHealth(circuit.providerId, maintenanceContext(), controller.signal)
          .then(
            (health: { state: string }) =>
              profileCircuits.finishProbe(
                circuit,
                health.state === "healthy" || health.state === "degraded",
              ),
            () => profileCircuits.finishProbe(circuit, false),
          )
          .finally(() => providerProbesInFlight.delete(probeId));
      }
    };
    const profileProbeTimer = setInterval(() => {
      probeRecoverableProviderCircuits();
    }, 30_000);
    profileProbeTimer.unref?.();
    ipcMain.handle(IPC.VOICE_STATE_GET, () =>
      orchestrationEnabled() ? conversationManager.getSnapshot() : null,
    );
    ipcMain.on(
      IPC.VOICE_PLAYBACK_EVENT,
      (_e: unknown, value: unknown) => {
        if (!orchestrationEnabled() || !value || typeof value !== "object") return;
        const event = value as Partial<VoicePlaybackEventPayload>;
        if (
          (event.type !== "started" &&
            event.type !== "completed" &&
            event.type !== "flushed") ||
          typeof event.occurredAtMs !== "number" ||
          !Number.isFinite(event.occurredAtMs)
        ) {
          return;
        }
        const v3Runtime = voiceV3ContinuousRuntime;
        if (v3Runtime && settingsManager.get("voiceFeatureFlags").v3ProviderEffects) {
          void v3Runtime
            .observePlaybackLifecycle({
              type: event.type,
              occurredAtMs: event.occurredAtMs,
            })
            .catch((error: unknown) => {
              audit.appError("V3 playback lifecycle failed", {
                category:
                  error instanceof Error ? error.name : "unknown_error",
              });
            });
        }
        if (event.type === "started") {
          void conversationManager.markPlaybackStarted(event.segmentId);
        } else if (event.type === "completed") {
          void conversationManager
            .markPlaybackCompleted(event.followUp === true)
            .then(() => probeRecoverableProviderCircuits());
        } else {
          void conversationManager
            .markPlaybackFlushed()
            .then(() => probeRecoverableProviderCircuits());
        }
      },
    );
    // Stamped on every outgoing speech chunk — greeting suppression checks it.
    let lastSpeechAt = 0;

    // Smart-ack cache: a few short phrases pre-synthesized once Kokoro is warm,
    // re-synthesized if the user changes the voice. Rotated per use.
    const ACK_PHRASES = ["Mm, let me see.", "One sec.", "Checking.", "On it."];
    let ackWavs: Buffer[] = [];
    let ackIdx = 0;
    let ackVoice = "";
    let wakeAckWav: Buffer | null = null;
    const refreshAckCache = () => {
      const voice = settingsManager.get("voiceTtsVoice") ?? DEFAULT_VOICE;
      if (voice === ackVoice) return;
      ackVoice = voice;
      Promise.all(
        ACK_PHRASES.map((p) =>
          synthesizeProviderBatch(
            p,
            voice,
            1.1,
            maintenanceContext(),
            false,
          ).then(
            (r: { audio: Buffer }) => r.audio,
          ),
        ),
      ).then(
        (ws: Buffer[]) => {
          ackWavs = ws;
          console.log(
            `[VOICE] ack cache ready (${ws.length} phrases, voice=${voice})`,
          );
        },
        (e: unknown) => console.log("[VOICE] ack cache failed:", String(e)),
      );
      synthesizeProviderBatch(
        "Yes?",
        voice,
        1.1,
        maintenanceContext(),
        false,
      ).then(
        (r: { audio: Buffer }) => {
          wakeAckWav = r.audio;
        },
        (e: unknown) =>
          console.log("[VOICE] wake ack synth failed:", String(e)),
      );
    };

    let recentFirstSpeechMs = 1_200;
    const cloudFallbackNoticeAt = new Map<string, number>();
    const speakStream = (outOfBand = false, followUp = false) => {
      const voice = settingsManager.get("voiceTtsVoice") ?? DEFAULT_VOICE;
      const baseSpeed = settingsManager.get("voiceTtsSpeed") ?? 1.1;
      const context = nextTurnContext();
      let planned = false;
      let expressiveAudioTagsRemaining = 2;
      if (unifiedSpeakerEnabled()) {
        const speech = startUnifiedSpeechTurn(
          {
            synthesizeSegment: (
              text: string,
              segmentId: string,
              tone: string | undefined,
              signal: AbortSignal,
            ) => {
              const speed = Math.min(
                1.3,
                Math.max(0.8, baseSpeed + (tone ? (TONE_DELTA[tone] ?? 0) : 0)),
              );
              const providers = selectedProviders();
              const providerId = selectedTtsProviderId(context);
              const remote = isCloudTtsProvider(providerId);
              const cloudConfiguration = remote
                ? cloudTtsConfiguration(providerId)
                : null;
              const profile = cloudConfiguration?.profile ?? null;
              const plainPerformance = prepareVoicePerformanceText(text, {
                preserveGeminiAudioTags: false,
                maxAudioTags: 0,
              });
              const expressivePerformance = prepareVoicePerformanceText(text, {
                preserveGeminiAudioTags:
                  providerId === GEMINI_STREAMING_TTS_PROVIDER_ID,
                maxAudioTags: expressiveAudioTagsRemaining,
              });
              if (providerId === GEMINI_STREAMING_TTS_PROVIDER_ID) {
                expressiveAudioTagsRemaining = Math.max(
                  0,
                  expressiveAudioTagsRemaining - expressivePerformance.audioTagsUsed,
                );
              }
              const appliedPerformance =
                providerId === GEMINI_STREAMING_TTS_PROVIDER_ID
                  ? expressivePerformance
                  : plainPerformance;
              if (
                appliedPerformance.audioTagsUsed > 0 ||
                appliedPerformance.audioTagsRemoved > 0
              ) {
                audit.voice("tts.performance", {
                  traceId: context.traceId,
                  turnId: context.turnId,
                  generation: context.generation,
                  providerId,
                  audioTagsUsed: appliedPerformance.audioTagsUsed,
                  audioTagsRemoved: appliedPerformance.audioTagsRemoved,
                });
              }
              const providerText =
                expressivePerformance.text || plainPerformance.text || text;
              const localFallbackText = plainPerformance.text || text;
              if (profile && cloudConfiguration) {
                const revision = profile.configurationRevision ?? 0;
                if (!cloudVoiceCatalog.get(providerId, revision))
                  cloudVoiceCatalog.set(
                    providerId,
                    revision,
                    cloudConfiguration.voices,
                  );
              }
              const voiceResolution = profile && cloudConfiguration
                ? cloudVoiceCatalog.resolveVoice(
                    providerId,
                    profile.configurationRevision ?? 0,
                    providers.preferredVoiceByProvider[providerId],
                    cloudConfiguration.defaultVoice,
                  )
                : { voiceId: voice, changed: false };
              const cloudVoice = voiceResolution.voiceId;
              if (profile && voiceResolution.changed) {
                const noticeKey = `${profile.profileId}:${profile.configurationRevision ?? 0}`;
                if (!notifiedInvalidCloudVoices.has(noticeKey)) {
                  notifiedInvalidCloudVoices.add(noticeKey);
                  notificationStore.addItem({
                    title: "Voice selection updated",
                    body: `The saved cloud voice is unavailable. Foxy is using ${cloudVoice}.`,
                    priority: "normal",
                    source: "voice-provider",
                  });
                }
              }
              const plan = {
                context,
                segmentId,
                text: providerText,
                voiceId: cloudVoice,
                speed,
                style: tone,
              };
              const fallbackBudget = new ProviderFallbackBudget({
                maxAttempts: 2,
                allowLocalFallback: providers.allowAutomaticLocalFallback,
                allowCloudFallback: providers.allowAutomaticCloudFallback,
              });
              fallbackBudget.claim(
                {
                  providerId,
                  locality: remote ? "cloud" : "local",
                  eligible: true,
                  consented: !remote || providers.allowCloudAssistantText,
                },
                false,
              );
              const selected = synthesizeWithSafeSegmentFallback({
                primary: () =>
                  providerRegistry.startTts(providerId, plan, signal),
                fallback: () => {
                  if (
                    !fallbackBudget.claim(
                      {
                        providerId: providers.localTtsId,
                        locality: "local",
                        eligible: true,
                        consented: true,
                      },
                      true,
                    )
                  ) {
                    throw new Error("TTS fallback attempt budget exhausted");
                  }
                  return providerRegistry.startTts(
                    providers.localTtsId,
                    { ...plan, text: localFallbackText, voiceId: voice },
                    signal,
                  );
                },
                allowFallback:
                  remote && providers.allowAutomaticLocalFallback === true,
                signal,
                onFallback: (error: unknown) => {
                  const category =
                    (error as { category?: string })?.category ?? "provider";
                  voiceDiagnostics.recordFallback(
                    "tts",
                    category,
                  );
                  console.warn(
                    `[VOICE:tts] trace=${context.traceId} segment=${segmentId} cloud failed before audio category=${category}; using local fallback`,
                  );
                  const now = Date.now();
                  const noticeKey = `${providerId}:${category}`;
                  if (now - (cloudFallbackNoticeAt.get(noticeKey) ?? 0) >= 60_000) {
                    cloudFallbackNoticeAt.set(noticeKey, now);
                    notificationStore.addItem({
                      title: "Cloud voice temporarily unavailable",
                      body:
                        category === "rate-limit" || category === "quota"
                          ? "Google Gemini reached its current usage limit. Foxy is using the local voice and will retry cloud voice automatically."
                          : "Foxy is using the local voice temporarily and will retry the selected cloud voice automatically.",
                      priority: "normal",
                      source: "voice-provider",
                    });
                  }
                },
              });
              return (async function* () {
                activeUnifiedTtsProviderId = providerId;
                if (remote) {
                  notchWindow.safeSend(IPC.VOICE_REMOTE_AUDIO_STATE, {
                    active: true,
                    kind: "tts",
                    providerId,
                    traceId: context.traceId,
                  });
                }
                try {
                  for await (const frame of selected) yield frame;
                } finally {
                  if (activeUnifiedTtsProviderId === providerId)
                    activeUnifiedTtsProviderId = null;
                  if (remote) {
                    notchWindow.safeSend(IPC.VOICE_REMOTE_AUDIO_STATE, {
                      active: false,
                      kind: "tts",
                      providerId,
                      traceId: context.traceId,
                    });
                  }
                }
              })();
            },
            send: (payload: unknown) => {
              if (!planned) {
                planned = true;
                if (orchestrationEnabled()) {
                  void conversationManager.markSpeechPlanned(
                    `unified-stream-${context.turnId}`,
                  );
                }
              }
              lastSpeechAt = Date.now();
              notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, payload);
            },
            ackFrame: () => {
              if (!ackWavs.length) return null;
              const wav = ackWavs[ackIdx++ % ackWavs.length];
              const metadata = readWavMetadata(wav);
              return {
                bytes: new Uint8Array(wav),
                mime: "audio/wav",
                encoding: "wav" as const,
                sampleRate: metadata.sampleRate,
                channels: metadata.channels,
                durationMs: metadata.durationMs,
                timestampMs: Date.now(),
                segmentId: `ack-${context.turnId}`,
                segmentSequence: 0,
                segmentFinal: true,
              };
            },
            // Ack only when recent meaningful audio latency predicts it will
            // finish before the real first frame; never play merely on a timer.
            shouldPlayAck: () => recentFirstSpeechMs >= 900,
            onFirstFrame: (elapsedMs: number) => {
              recentFirstSpeechMs = Math.round(
                recentFirstSpeechMs * 0.7 + elapsedMs * 0.3,
              );
              logVoiceLatency(context, "first-speech-chunk", elapsedMs);
            },
          },
          { context, outOfBand, micAfter: followUp },
        );
        const abort = () => speech.abort();
        activeUnifiedSpeechAbort?.();
        activeUnifiedSpeechAbort = abort;
        return {
          feed: (text: string, msgIndex: number) => speech.feed(text, msgIndex),
          finish: () =>
            speech.finish().finally(() => {
              if (activeUnifiedSpeechAbort === abort)
                activeUnifiedSpeechAbort = null;
            }),
          abort: () => {
            abort();
            if (activeUnifiedSpeechAbort === abort)
              activeUnifiedSpeechAbort = null;
          },
        };
      }
      const speech = startSpeechTurn(
        {
          createSynth: (
            o: { voice: string; speed: number },
            onWav: (w: Buffer) => void,
            onDone: () => void,
          ) => {
            let providerFailed = false;
            const onError = (e: unknown) => {
              providerFailed = true;
              if (orchestrationEnabled()) {
                providerRegistry.reportFailure(
                  selectedProviders().localTtsId,
                  e,
                );
              }
              console.log("[VOICE] stream synth error:", String(e));
            };
            if (!orchestrationEnabled()) {
              return createSpeechStream(
                o.voice,
                o.speed,
                onWav,
                onDone,
                onError,
              );
            }
            return selectedKokoro().createTextStream(
              o.voice,
              o.speed,
              onWav,
              () => {
                if (!providerFailed) {
                  providerRegistry.reportSuccess(
                    selectedProviders().localTtsId,
                  );
                }
                onDone();
              },
              onError,
            );
          },
          send: (p: unknown) => {
            if (!planned) {
              planned = true;
              if (orchestrationEnabled()) {
                void conversationManager.markSpeechPlanned(
                  `legacy-stream-${context.turnId}`,
                );
              }
            }
            lastSpeechAt = Date.now();
            notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, p);
          },
          ackWav: () =>
            ackWavs.length ? ackWavs[ackIdx++ % ackWavs.length] : null,
          toneDelta: (t: string | undefined) => (t ? (TONE_DELTA[t] ?? 0) : 0),
          onLatency: (metric: {
            stage: string;
            context: VoiceTurnContext;
            elapsedMs: number;
          }) =>
            logVoiceLatency(metric.context, metric.stage, metric.elapsedMs),
        },
        {
          turnId: context.turnId,
          context,
          voice,
          baseSpeed,
          outOfBand,
          micAfter: followUp,
        },
      );
      return {
        feed: (text: string, msgIndex: number) => {
          speech.feed(text, msgIndex);
        },
        finish: () => speech.finish(),
        abort: () => speech.abort(),
      };
    };

    const speakText = (
      t: string,
      outOfBand = false,
      thenRecord = false,
    ): void => {
      const voice = settingsManager.get("voiceTtsVoice") ?? DEFAULT_VOICE;
      const baseSpeed = settingsManager.get("voiceTtsSpeed") ?? 1.1;
      const parsed = parseTone(t);
      const text = stripVoicePerformanceTags(parsed.text);
      const tone = parsed.tone;
      const delta = tone ? (TONE_DELTA[tone] ?? 0) : 0;
      const speed = Math.min(1.3, Math.max(0.8, baseSpeed + delta));
      const context = nextTurnContext();
      if (orchestrationEnabled() && text.trim()) {
        void conversationManager.markSpeechPlanned(
          `legacy-one-shot-${context.turnId}`,
        );
      }
      synthesizeProviderBatch(text, voice, speed, context, true).then(
        (r: { audio: Buffer; mime: string }) => {
          if (!turnTracker.isCurrent(context)) {
            console.log(
              `[VOICE] dropping cancelled local TTS trace=${context.traceId} turn=${context.turnId} generation=${context.generation}`,
            );
            return;
          }
          lastSpeechAt = Date.now();
          logVoiceLatency(
            context,
            "first-speech-chunk",
            lastSpeechAt - context.turnStartedAtMs,
          );
          const metadata = readWavMetadata(r.audio);
          notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, {
            bytes: r.audio,
            mime: r.mime,
            encoding: "wav",
            sampleRate: metadata.sampleRate,
            channels: metadata.channels,
            durationMs: metadata.durationMs,
            timestampMs: lastSpeechAt,
            segmentId: `one-shot-${context.turnId}`,
            segmentSequence: 0,
            segmentFinal: true,
            turnId: context.turnId,
            traceId: context.traceId,
            sessionId: context.sessionId,
            generation: context.generation,
            turnStartedAtMs: context.turnStartedAtMs,
            chunkCreatedAtMs: lastSpeechAt,
            seq: 0,
            final: true,
            outOfBand,
            thenRecord,
          });
        },
        (err: unknown) => {
          if (!turnTracker.isCurrent(context)) return;
          console.log(
            "[VOICE] local TTS failed → speechSynthesis fallback:",
            String(err),
          );
          notchWindow.safeSend(IPC.VOICE_SPEAK, { text, outOfBand });
        },
      );
    };

    const legacyVoiceSession = new VoiceSession({
      speak: speakText,
      speakStream: (oob = false, followUp = false) =>
        speakStream(oob, followUp),
      stopSpeaking: () => stopVoiceOutput("session-stop"),
      onFastIntent: (intent: string) => {
        const traceId = pendingInputTraceId ?? activeVoiceContext?.traceId ?? "none";
        console.log(`[VOICE:latency] trace=${traceId} stage=local-intent intent=${intent} elapsedMs=0`);
        audit.voice("intent.local", { traceId, intent, elapsedMs: 0 });
      },
      permissions: {
        hasPending: () => permissionManager.hasPending(),
        approveSelected: () => permissionManager.approveSelected(),
        denySelected: () => permissionManager.denySelected(),
        deferSelected: () => permissionManager.deferSelected(),
      },
      resolve: (id: string, choiceId: string) =>
        interactionBroker.resolve(id, choiceId),
      persistedSession: {
        get: () => ({
          id: settingsManager.get("voiceSessionId"),
          date: settingsManager.get("voiceSessionDate"),
        }),
        set: (id: string, date: string) => {
          settingsManager.set("voiceSessionId", id);
          settingsManager.set("voiceSessionDate", date);
        },
      },
      tools: {
        stageProposal: (raw: string) => {
          try {
            const parsed = parseCompatibilityProposal(raw);
            return parsed.structured
              ? voiceToolRouter.propose(parsed.proposal)
              : { preview: parsed.preview, structured: false };
          } catch (error) {
            console.warn("[VOICE:tool] invalid proposal:", String(error));
            return {
              preview: "I can't safely understand that action.",
              structured: true,
              denialReason: "invalid-proposal",
            };
          }
        },
        approveActive: (requestId: string) =>
          voiceToolRouter.approveActive(requestId),
        declineActive: (requestId?: string) =>
          voiceToolRouter.declineActive(requestId),
        invalidateActive: (reason: string) =>
          voiceToolRouter.invalidateActive(reason),
      },
      brain: {
        ask: (
          text: string,
          sid?: string,
          model?: string,
          authorization?: AuthorizedVoiceToolInvocation,
        ) => {
          ensureVoiceConfig();
          const generation = generationQuarantine.capture();
          console.log(
            `[VOICE] brain ask (session=${sid ?? "new"}, model=${model ?? "default"}, authorizedTool=${authorization?.toolName ?? "none"}):`,
            JSON.stringify(text),
          );
          const t0 = Date.now();
          return voiceBrain.ask(text, sid, model, authorization).then(
            (r: { text?: string; sessionId?: string }) => {
              if (authorization)
                voiceToolRouter.completeAuthorized(
                  authorization.requestId,
                  true,
                );
              generationQuarantine.assertCurrent(generation, "brain-result");
              console.log(
                `[VOICE] brain reply in ${Math.round((Date.now() - t0) / 1000)}s:`,
                JSON.stringify((r.text ?? "").slice(0, 100)),
              );
              return r;
            },
            (err: unknown) => {
              if (authorization)
                voiceToolRouter.completeAuthorized(
                  authorization.requestId,
                  false,
                );
              console.log("[VOICE] brain FAILED:", String(err));
              throw err;
            },
          );
        },
        askStream: (
          text: string,
          sid: string | undefined,
          model: string | undefined,
          authorization: AuthorizedVoiceToolInvocation | undefined,
          onDelta: (t: string, m: number) => void,
        ) => {
          ensureVoiceConfig();
          const generation = generationQuarantine.capture();
          const context = activeVoiceContext;
          console.log(
            `[VOICE] brain askStream (session=${sid ?? "new"}, model=${model ?? "default"}, authorizedTool=${authorization?.toolName ?? "none"}):`,
            JSON.stringify(text),
          );
          const t0 = Date.now();
          let first = 0;
          return voiceBrain
            .askStream(
              text,
              sid,
              model,
              authorization,
              (t: string, m: number) => {
                if (
                  !generationQuarantine.accept(
                    generation,
                    "brain-stream-delta",
                  )
                ) {
                  return;
                }
                if (!first) {
                  first = Date.now();
                  if (context)
                    logVoiceLatency(context, "llm-first-delta", first - t0);
                  else console.log(`[VOICE] first delta in ${first - t0}ms`);
                }
                onDelta(t, m);
              },
            )
            .then(
              (r: { text?: string; sessionId?: string }) => {
                if (authorization)
                  voiceToolRouter.completeAuthorized(
                    authorization.requestId,
                    true,
                  );
                generationQuarantine.assertCurrent(
                  generation,
                  "brain-stream-result",
                );
                console.log(
                  `[VOICE] stream turn done in ${Math.round((Date.now() - t0) / 1000)}s (first delta ${first ? first - t0 : "-"}ms):`,
                  JSON.stringify((r.text ?? "").slice(0, 100)),
                );
                return r;
              },
              (err: unknown) => {
                if (authorization)
                  voiceToolRouter.completeAuthorized(
                    authorization.requestId,
                    false,
                  );
                console.log("[VOICE] brain stream FAILED:", String(err));
                throw err;
              },
            );
        },
        abort: () => voiceBrain.abort(),
      },
    });
    const voiceSession = new ManagedVoiceSession(
      legacyVoiceSession,
      conversationManager,
      orchestrationEnabled,
    );

    let unregisterVoice: (() => void) | null = null;
    let warmedVoiceMode = "";
    const applyVoiceEnabled = () => {
      const enabled = settingsManager.get("voiceEnabled") ?? false;
      if (enabled && !interactionBroker.hasChannel("voice")) {
        unregisterVoice = interactionBroker.registerChannel(voiceSession);
      } else if (!enabled && interactionBroker.hasChannel("voice")) {
        unregisterVoice?.();
        unregisterVoice = null;
        warmedVoiceMode = "";
        if (orchestrationEnabled()) {
          void conversationManager.cancel("voice-disabled");
        }
      }
      if (enabled) {
        const providers = selectedProviders();
        const useRegistry = orchestrationEnabled();
        const realtimeSttId = selectedRealtimeSttProviderId(randomUUID());
        const useStreamingStt = realtimeSttId !== null;
        const useUnifiedTts = unifiedSpeakerEnabled();
        const mode = `${useRegistry ? "registry" : "legacy"}:${
          useStreamingStt ? realtimeSttId : providers.localSttId
        }:${useUnifiedTts ? "unified" : "legacy-speaker"}:${providers.localTtsId}`;
        if (mode === warmedVoiceMode) return;
        warmedVoiceMode = mode;
        // Pre-warm the whole voice stack so the first turn is instant-ish:
        // STT model, TTS model, then the ack phrases (needs TTS warm).
        const warmups: Array<Promise<void>> = [];
        if (useRegistry || useStreamingStt) {
          warmups.push(
            useStreamingStt && realtimeSttId === streamingWhisperProviderId
              ? ensureStreamingSttWarm("voice-enabled")
              : providerRegistry.warmup(
                  useStreamingStt ? realtimeSttId! : providers.localSttId,
                ),
          );
        } else {
          void nativeWhisper.warmup().catch(() => {});
        }
        if (useRegistry || useUnifiedTts)
          warmups.push(providerRegistry.warmup(providers.localTtsId));
        else
          warmupLocalTts();
        void Promise.all(warmups).catch((error: unknown) =>
          console.log("[VOICE:provider] warm-up failed:", String(error)),
        );
        refreshAckCache();
      }
    };
    console.log(
      "[VOICE] orchestration feature flags:",
      JSON.stringify(settingsManager.get("voiceFeatureFlags")),
    );
    void syncVoiceV3ShadowRuntime();
    applyVoiceEnabled();
    syncVoiceV3Media("voice-core-start");
    settingsManager.onChange(applyVoiceEnabled);
    let orchestrationWasEnabled = orchestrationEnabled();
    settingsManager.onChange(() => {
      voiceRollout.reconcileDependencies(
        "settings dependency guard",
      );
      void syncVoiceV3ShadowRuntime();
      syncVoiceV3Media("settings-changed");
      const orchestrationIsEnabled = orchestrationEnabled();
      if (orchestrationWasEnabled && !orchestrationIsEnabled) {
        // A rollout rollback must stop the active generation before the legacy
        // adapter becomes authoritative. Otherwise the old LLM/TTS work can
        // finish later and speak after the feature visibly resets to off.
        interruptActiveVoice("orchestration-flag-disabled");
      } else if (!orchestrationIsEnabled) {
        void conversationManager.cancel("orchestration-flag-disabled");
      }
      orchestrationWasEnabled = orchestrationIsEnabled;
      if (
        activeProviderSttId === OPENAI_REALTIME_STT_PROVIDER_ID &&
        !cloudSttEligible()
      ) {
        activeProviderSttAbort?.abort("cloud-stt-policy-revoked");
      }
      if (
        activeUnifiedTtsProviderId !== null &&
        isCloudTtsProvider(activeUnifiedTtsProviderId) &&
        !cloudTtsEligible()
      ) {
        activeUnifiedSpeechAbort?.();
      }
    });
    // Voice change → re-synthesize the ack phrases in the new voice.
    settingsManager.onChange(() => {
      if (settingsManager.get("voiceEnabled")) refreshAckCache();
    });
    // Wake-mic lifecycle. The notch window is DESTROYED AND RECREATED on every
    // resize, and a did-finish-load push races React's mount (and dies with the
    // first window's webContents anyway) — so the renderer PULLS the state on
    // mount (same re-hydration pattern as INTERACTION_GET_ACTIVE) and the push
    // only covers live settings toggles.
    const wakeShouldListen = () =>
      (settingsManager.get("voiceEnabled") ?? false) &&
      (settingsManager.get("voiceFeatureFlags").v3ContinuousMedia === true &&
      settingsManager.get("voiceFeatureFlags").v3SemanticTurn === true
        ? true
        : (settingsManager.get("voiceWakeEnabled") ?? false));
    ipcMain.handle(IPC.VOICE_WAKE_GET, () => wakeShouldListen());
    settingsManager.onChange(() =>
      notchWindow.safeSend(IPC.VOICE_WAKE_STATE, wakeShouldListen()),
    );

    // Presence: first interaction of the day speaks the local-data brief;
    // later unlocks a short welcome. Launch counts as a wake (after TTS warm).
    const { GreetingService } = require("./agent/greeting/greeting-service");
    const greetingService = new GreetingService({
      isEnabled: () =>
        (settingsManager.get("voiceEnabled") ?? false) &&
        (settingsManager.get("greetingEnabled") ?? true),
      isBusy: () => voiceBrain.busy() || Date.now() - lastSpeechAt < 10_000,
      meetingsToday: () => agentConnectorService.getMeetingsToday(),
      speak: (t: string) => speakText(t, true), // outOfBand: notch is idle
      getState: () => ({
        lastGreetingDate: settingsManager.get("lastGreetingDate"),
        lastGreetingAt: settingsManager.get("lastGreetingAt"),
      }),
      setState: (s: { lastGreetingDate: string; lastGreetingAt: number }) => {
        settingsManager.set("lastGreetingDate", s.lastGreetingDate);
        settingsManager.set("lastGreetingAt", s.lastGreetingAt);
      },
      now: () => new Date(),
    });
    setTimeout(() => greetingService.onWake(), 4000); // let TTS warm first
    powerMonitor.on("unlock-screen", () => greetingService.onWake());
    // Debug: Testing tab / devtools can fire the greeting on demand.
    ipcMain.handle(IPC.AGENT_TEST_GREETING, () => {
      greetingService.onWake({ ignoreThrottle: true });
      return { ok: true };
    });

    // Start-at-login: the toggle reads back OS truth, never a cached guess.
    ipcMain.handle(IPC.AUTOSTART_GET, () => ({
      enabled: app.getLoginItemSettings().openAtLogin,
    }));
    ipcMain.handle(IPC.AUTOSTART_SET, (_e: unknown, enabled: boolean) => {
      // Dev (unpackaged) must point the login item at electron.exe + app path.
      app.setLoginItemSettings(
        app.isPackaged
          ? { openAtLogin: !!enabled }
          : {
              openAtLogin: !!enabled,
              path: process.execPath,
              args: [path.resolve(app.getAppPath())],
            },
      );
      settingsManager.set("autoStartEnabled", !!enabled);
      return { enabled: app.getLoginItemSettings().openAtLogin };
    });

    ipcMain.on(IPC.VOICE_UTTERANCE, (_e: unknown, text: string) => {
      beginInputTrace();
      console.log(
        "[VOICE] utterance received from renderer:",
        JSON.stringify(text),
      );
      void voiceSession.handleUtterance(text);
    });
    ipcMain.on(IPC.VOICE_SET_ENABLED, (_e: unknown, enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        audit.voice("voice.enabled_rejected", {
          category: "invalid-schema",
        });
        return;
      }
      console.log("[VOICE] voiceEnabled set to", enabled);
      settingsManager.set("voiceEnabled", enabled);
      if (
        enabled &&
        settingsManager.get("voiceFeatureFlags")
          .v3ContinuousMedia === true
      ) {
        publishVoiceV3DeviceCommand(
          voiceV3MediaPolicy.setPrivacy(
            "engaged",
            "explicit-voice-enable-gesture",
          ),
        );
      }
    });

    // Text-drive (voice replica): type a command → run the SAME brain (claude +
    // MCP), return the reply text, and optionally voice it. For when speaking
    // isn't possible (public place). Multi-turn via its own session.
    let textSession: string | undefined;
    ipcMain.handle(
      IPC.VOICE_TEXT_QUERY,
      async (_e: unknown, text: string, speak: boolean) => {
        const q = (text ?? "").trim();
        if (!q) return { ok: false, error: "empty" };
        console.log(
          "[VOICE] text query:",
          JSON.stringify(q),
          "speak=",
          !!speak,
        );
        try {
          ensureVoiceConfig();
          const model = pickVoiceModel(q);
          if (speak) {
            const stream = speakStream(true);
            try {
              const reply = await voiceBrain.askStream(
                q,
                textSession,
                model,
                false,
                (t: string, m: number) => stream.feed(t, m),
              );
              if (reply.sessionId) textSession = reply.sessionId;
              const { confirm } = await stream.finish();
              // A write proposal from the Testing tab: show + speak it; the
              // user types yes/no as their next message (same session).
              if (confirm) speakText(`[tone:neutral] ${confirm}`, true);
              return {
                ok: true,
                text: stripVoicePerformanceTags(parseTone(reply.text).text),
              };
            } catch (streamErr) {
              stream.abort();
              console.log(
                "[VOICE] text query stream failed → batch:",
                String(streamErr),
              );
              // fall through to the batch path below
            }
          }
          const reply = await voiceBrain.ask(q, textSession, model);
          if (reply.sessionId) textSession = reply.sessionId;
          if (speak) speakText(reply.text, true);
          return {
            ok: true,
            text: stripVoicePerformanceTags(parseTone(reply.text).text),
          };
        } catch (e) {
          console.log("[VOICE] text query failed:", String(e));
          return {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      },
    );

    const toF32 = (data: unknown): Float32Array =>
      data instanceof Float32Array
        ? data
        : ArrayBuffer.isView(data)
          ? new Float32Array(
              (data as ArrayBufferView).buffer,
              (data as ArrayBufferView).byteOffset,
              Math.floor((data as ArrayBufferView).byteLength / 4),
            )
          : new Float32Array(data as ArrayBuffer);
    const isCaptureTraceId = (value: unknown): value is string =>
      typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/.test(value);
    const v3LiveTranscriptEligible = (): boolean => {
      const flags = settingsManager.get("voiceFeatureFlags");
      const media = voiceV3MediaPolicy.current();
      return (
        flags.v3SemanticTurn === true &&
        flags.v3ProviderEffects === true &&
        media.desired === "open" &&
        media.privacyMode === "engaged" &&
        !!media.sessionId
      );
    };
    const submitV3LiveTranscript = async (
      text: string,
      durationMs: number,
      duringAssistantSpeech: boolean,
      renderCorrelation = 0,
    ): Promise<boolean> => {
      if (!v3LiveTranscriptEligible()) return false;
      const runtime = voiceV3ContinuousRuntime;
      if (!runtime) {
        audit.voice("v3.live_transcript_rejected", {
          category: "runtime-unavailable",
        });
        voiceRollout.record(
          "v3-semantic-safety",
          "live transcript arrived before runtime",
        );
        return true;
      }
      await runtime.observeTranscriptWindow({
        transcript: text,
        durationMs: Math.max(200, Math.min(120_000, durationMs)),
        duringAssistantSpeech,
        foregroundInteraction: true,
        renderCorrelation,
        occurredAtMs: Date.now(),
      });
      audit.voice("v3.live_transcript_submitted", {
        duringAssistantSpeech,
        durationMs: Math.round(durationMs),
        characters: text.length,
      });
      return true;
    };

    const handleCapturedAudio = async (
      pcm: Float32Array,
      traceId: string,
      captureStartedAtMs: number,
      endpointAtMs: number,
    ): Promise<void> => {
      const receivedAtMs = Date.now();
      console.log(
        `[VOICE:latency] trace=${traceId} stage=audio-received captureMs=${Math.max(0, receivedAtMs - captureStartedAtMs)} transportMs=${Math.max(0, receivedAtMs - endpointAtMs)}`,
      );
      console.log(
        `[VOICE] audio received: ${pcm.length} samples (${(pcm.length / 16000).toFixed(1)}s) — transcribing`,
      );
      const sttStartedAtMs = Date.now();
      try {
        const text = (await transcribeProviderPcm(pcm, traceId)).trim();
        await handleFinalTranscript(
          text,
          traceId,
          sttStartedAtMs,
          "batch",
          endpointAtMs - captureStartedAtMs,
        );
      } catch (e) {
        console.log("[VOICE] transcribe/handle failed:", String(e));
        stopVoiceOutput("transcribe-failed");
        if (orchestrationEnabled())
          void conversationManager.cancel("transcribe-failed");
      }
    };

    async function handleFinalTranscript(
      rawText: string,
      traceId: string,
      sttStartedAtMs: number,
      source: "streaming" | "batch" | "batch-fallback",
      speechDurationMs = 1_000,
    ): Promise<void> {
      const text = rawText.trim();
      beginInputTrace(traceId);
      console.log(
        `[VOICE:latency] trace=${traceId} stage=stt-complete source=${source} elapsedMs=${Date.now() - sttStartedAtMs}`,
      );
      console.log(
        `[VOICE] transcript received source=${source} chars=${text.length}`,
      );
      if (!text) {
        stopVoiceOutput("empty-transcript");
        if (orchestrationEnabled())
          void conversationManager.cancel("empty-transcript");
        return;
      }
      if (
        await submitV3LiveTranscript(
          text,
          Math.max(200, speechDurationMs),
          false,
        )
      ) {
        return;
      }
      await voiceSession.handleUtterance(text);
    }

    // Legacy full-turn payload remains the default-off compatibility path.
    ipcMain.on(IPC.VOICE_AUDIO, async (_e: unknown, data: unknown) => {
      const envelope =
        data && typeof data === "object" && "pcm" in data
          ? (data as {
              pcm: unknown;
              traceId?: unknown;
              captureStartedAtMs?: unknown;
              endpointAtMs?: unknown;
            })
          : null;
      const pcm = toF32(envelope?.pcm ?? data);
      if (pcm.length > 960_000) {
        stopVoiceOutput("capture-too-large");
        return;
      }
      const traceId =
        isCaptureTraceId(envelope?.traceId) ? envelope.traceId : randomUUID();
      const receivedAtMs = Date.now();
      const captureStartedAtMs =
        typeof envelope?.captureStartedAtMs === "number"
          ? envelope.captureStartedAtMs
          : receivedAtMs;
      const endpointAtMs =
        typeof envelope?.endpointAtMs === "number"
          ? envelope.endpointAtMs
          : receivedAtMs;
      await handleCapturedAudio(
        pcm,
        traceId,
        captureStartedAtMs,
        endpointAtMs,
      );
    });

    // Feature-on path: bounded 20 ms frames reach streaming Whisper while a
    // current-turn-only accumulator remains available for batch fallback.
    ipcMain.on(IPC.VOICE_AUDIO_FRAME, (_e: unknown, value: unknown) => {
      if (!settingsManager.get("voiceFeatureFlags").audioWorkletCapture) return;
      if (!value || typeof value !== "object") return;
      const frame = value as VoiceCaptureFramePayload;
      let stream = captureStreams.get(frame.traceId);
      try {
        if (!stream) {
          if (frame.sequence !== 0) {
            console.warn(
              `[VOICE:capture] rejected first frame trace=${isCaptureTraceId(frame.traceId) ? frame.traceId : "invalid"} sequence=${String(frame.sequence)} activeStreams=${captureStreams.size}`,
            );
            stopVoiceOutput("capture-stream-invalid");
            return;
          }
          if (captureStreams.size) {
            console.warn(
              `[VOICE:capture] superseding ${captureStreams.size} stale stream(s) with trace=${isCaptureTraceId(frame.traceId) ? frame.traceId : "invalid"}`,
            );
            for (const stale of captureStreams.values())
              stale.cancel("superseded-capture");
            captureStreams.clear();
          }
          const accumulator = new CaptureFrameAccumulator(frame.traceId);
          if (orchestrationEnabled())
            void conversationManager.beginCapture(frame.traceId);
          const realtimeProviderId = selectedRealtimeSttProviderId(frame.traceId);
          const fallbackBudget = new ProviderFallbackBudget({
            maxAttempts: 2,
            allowLocalFallback: selectedProviders().allowAutomaticLocalFallback,
            allowCloudFallback: selectedProviders().allowAutomaticCloudFallback,
          });
          if (realtimeProviderId) {
            fallbackBudget.claim(
              {
                providerId: realtimeProviderId,
                locality:
                  realtimeProviderId === OPENAI_REALTIME_STT_PROVIDER_ID
                    ? "cloud"
                    : "local",
                eligible: true,
                consented:
                  realtimeProviderId !== OPENAI_REALTIME_STT_PROVIDER_ID ||
                  selectedProviders().allowCloudMicrophoneAudio,
              },
              false,
            );
          }
          const liveFrames = realtimeProviderId
            ? new LiveVoiceFrameStream({ maxFrames: 100, maxBytes: 131_072 })
            : null;
          const controller = liveFrames ? new AbortController() : null;
          const streamingResult =
            liveFrames && controller
              ? runStreamingTranscription(
                  frame.traceId,
                  liveFrames,
                  controller,
                  realtimeProviderId!,
                )
              : null;
          // The endpoint handler awaits this promise. Attach a rejection
          // observer now so an early worker failure cannot become unhandled.
          void streamingResult?.catch(() => {});
          stream = {
            accumulator,
            liveFrames,
            controller,
            providerId: realtimeProviderId,
            fallbackBudget,
            streamingResult,
            streamingUnavailable: false,
            ended: false,
            cancelled: false,
            sttStartedAtMs: Date.now(),
            cancel(reason = "capture-cancelled") {
              this.cancelled = true;
              this.accumulator.cancel();
              this.liveFrames?.fail(new Error("voice capture cancelled"));
              this.controller?.abort(reason);
            },
          };
          captureStreams.set(frame.traceId, stream);
        }
        const accepted = stream.accumulator.push(frame);
        if (stream.liveFrames && !stream.streamingUnavailable) {
          const bytes = new Uint8Array(
            frame.data.buffer,
            frame.data.byteOffset,
            frame.data.byteLength,
          );
          const streamed = stream.liveFrames.push({
            sequence: frame.sequence,
            timestampMs: frame.timestampMs,
            durationMs: frame.durationMs,
            sampleRate: frame.sampleRate,
            channels: frame.channels,
            encoding: "pcm_f32le",
            data: bytes,
          });
          if (!streamed) {
            stream.streamingUnavailable = true;
            stream.liveFrames.fail(
              new Error("streaming STT input capacity reached"),
            );
            stream.controller?.abort("stream-capacity");
            console.warn(
              `[VOICE:stt] trace=${frame.traceId} streaming input capacity reached; batch fallback armed`,
            );
          }
        }
        if (
          !accepted &&
          stream.accumulator.stats().droppedForCapacity === 1
        ) {
          console.warn(
            `[VOICE:capture] trace=${frame.traceId} bounded-capacity reached`,
          );
        }
      } catch (error) {
        stream?.cancel("invalid-frame");
        captureStreams.delete(frame.traceId);
        console.warn(
          `[VOICE:capture] invalid frame trace=${isCaptureTraceId(frame.traceId) ? frame.traceId : "invalid"} category=${(error as { category?: string }).category ?? "invalid"}`,
        );
        stopVoiceOutput("capture-stream-invalid");
        if (orchestrationEnabled())
          void conversationManager.cancel("capture-stream-invalid");
      }
    });
    ipcMain.on(
      IPC.VOICE_AUDIO_STREAM_END,
      async (_e: unknown, value: unknown) => {
        if (!settingsManager.get("voiceFeatureFlags").audioWorkletCapture) return;
        if (!value || typeof value !== "object") return;
        const end = value as VoiceCaptureStreamEndPayload;
        const stream =
          typeof end.traceId === "string"
            ? captureStreams.get(end.traceId)
            : undefined;
        if (
          !stream ||
          typeof end.captureStartedAtMs !== "number" ||
          !Number.isFinite(end.captureStartedAtMs) ||
          typeof end.endpointAtMs !== "number" ||
          !Number.isFinite(end.endpointAtMs) ||
          end.endpointAtMs < end.captureStartedAtMs
        ) {
          stopVoiceOutput("capture-stream-missing");
          return;
        }
        if (stream.ended) return;
        stream.ended = true;
        stream.liveFrames?.close();
        const stats = stream.accumulator.stats();
        console.log(
          `[VOICE:capture] trace=${end.traceId} frames=${stats.acceptedFrames} missing=${stats.missingFrames} capacityDrops=${stats.droppedForCapacity}`,
        );
        audit.voice("capture.completed", {
          traceId: end.traceId,
          frames: stats.acceptedFrames,
          missingFrames: stats.missingFrames,
          capacityDrops: stats.droppedForCapacity,
          captureMs: Math.max(0, end.endpointAtMs - end.captureStartedAtMs),
        });
        if (!stats.acceptedFrames) {
          captureStreams.delete(end.traceId);
          stream.cancel("empty-capture-stream");
          stopVoiceOutput("empty-capture-stream");
          if (orchestrationEnabled())
            void conversationManager.cancel("empty-capture-stream");
          return;
        }
        if (!stream.streamingResult) {
          captureStreams.delete(end.traceId);
          const { pcm } = stream.accumulator.finish();
          await handleCapturedAudio(
            pcm,
            end.traceId,
            end.captureStartedAtMs,
            end.endpointAtMs,
          );
          return;
        }
        try {
          const resolution = await resolveStreamingSttWithBatchFallback({
            streaming: stream.streamingResult,
            batchFallback: async (streamingError: unknown) => {
              if (stream.cancelled) throw streamingError;
              const cloudReplay =
                stream.providerId === OPENAI_REALTIME_STT_PROVIDER_ID;
              const localProviderId = selectedProviders().localSttId;
              if (!stream.fallbackBudget.claim(
                {
                  providerId: localProviderId,
                  locality: "local",
                  eligible: true,
                  consented: true,
                },
                true,
              )) {
                throw streamingError;
              }
              voiceDiagnostics.recordFallback(
                "stt",
                `${cloudReplay ? "cloud" : "local"}-${(streamingError as { category?: string })?.category ?? "provider"}`,
              );
              console.warn(
                `[VOICE:stt] trace=${end.traceId} streaming failed category=${
                  (streamingError as { category?: string })?.category ?? "provider"
                }; using bounded batch fallback`,
              );
              const { pcm } = stream.accumulator.finish();
              if (!pcm.length) return "";
              return transcribeProviderPcm(pcm, end.traceId);
            },
          });
          if (stream.cancelled) return;
          // Streaming success never assembles the compatibility PCM copy.
          stream.accumulator.cancel();
          await handleFinalTranscript(
            resolution.text,
            end.traceId,
            stream.sttStartedAtMs,
            resolution.source,
            end.endpointAtMs - end.captureStartedAtMs,
          );
        } catch (error) {
          if (!stream.cancelled) {
            console.warn(
              `[VOICE:stt] trace=${end.traceId} streaming and fallback failed category=${
                (error as { category?: string })?.category ?? "provider"
              }`,
            );
            stopVoiceOutput("transcribe-failed");
          }
        } finally {
          if (captureStreams.get(end.traceId) === stream)
            captureStreams.delete(end.traceId);
        }
      },
    );
    ipcMain.on(
      IPC.VOICE_AUDIO_STREAM_CANCEL,
      (_e: unknown, value: unknown) => {
        if (!value || typeof value !== "object") return;
        const cancel = value as VoiceCaptureStreamCancelPayload;
        if (!isCaptureTraceId(cancel.traceId)) return;
        const reason =
          cancel.reason === "no-speech" ||
          cancel.reason === "capture-failed" ||
          cancel.reason === "capture-unavailable" ||
          cancel.reason === "user-cancel"
            ? cancel.reason
            : "user-cancel";
        const stream = captureStreams.get(cancel.traceId);
        stream?.cancel(reason);
        captureStreams.delete(cancel.traceId);
        if (stream && orchestrationEnabled())
          void conversationManager.cancel(`capture-${reason}`);
        console.log(
          `[VOICE:capture] trace=${cancel.traceId} cancelled reason=${reason}`,
        );
        audit.voice("capture.cancelled", { traceId: cancel.traceId, reason });
      },
    );

    // Wake word / barge-in: a gated ~2s window from the always-on listener,
    // tagged with what the renderer was doing. Idle → wake semantics; during
    // playback → whole-utterance commands only ("stop" / "hey foxy …") so
    // Foxy's own voice through the speakers can't trigger anything.
    let wakeInFlight = false;
    ipcMain.on(
      IPC.VOICE_WAKE_AUDIO,
      async (
        _e: unknown,
        data: unknown,
        duringRaw?: unknown,
        duplexModeRaw?: unknown,
        preemptedRaw?: unknown,
      ) => {
        if (wakeInFlight) return;
        wakeInFlight = true;
        try {
          const pcm = toF32(data);
          const text = (
            await transcribeProviderPcm(pcm, randomUUID())
          ).trim();
          const during = duringRaw === "speaking" ? "speaking" : "idle";
          const duplexMode =
            during === "speaking" &&
            duplexModeRaw === "full" &&
            settingsManager.get("voiceFeatureFlags").naturalBargeIn === true
              ? "full"
              : duplexModeRaw === "half"
                ? "half"
                : "command";
          const preempted = preemptedRaw === true && duplexMode === "full";
          // In an engaged V3 session this is a continuous transcript window,
          // not a wake-word command. The actor decides whether it is ordinary
          // conversation, a backchannel, control, or a true interruption.
          // Legacy wake matching exists only behind the explicit V3 rollback.
          if (
            text &&
            (await submitV3LiveTranscript(
              text,
              (pcm.length / 16_000) * 1_000,
              during === "speaking",
              during === "speaking" && duplexMode !== "full" ? 0.9 : 0,
            ))
          ) {
            return;
          }
          const action = routeWakeTranscript(text, during, duplexMode) as {
            kind: string;
            text?: string;
          };
          if (action.kind !== "ignore") {
            console.log(
              `[VOICE] wake(${during}):`,
              action.kind,
              JSON.stringify(text),
            );
          } else if (text) {
            console.log(
              "[VOICE] wake miss:",
              JSON.stringify(text.slice(0, 40)),
            );
          }
          switch (action.kind) {
            case "ask":
              beginInputTrace();
              void voiceSession.handleUtterance(action.text!, {
                outOfBand: true,
              });
              break;
            case "wake":
              if (wakeAckWav) {
                // thenRecord: the renderer opens the mic when the clip ENDS —
                // a fixed delay raced the clip length (live-log verified).
                const context = nextTurnContext();
                const chunkCreatedAtMs = Date.now();
                notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, {
                  bytes: wakeAckWav,
                  mime: "audio/wav",
                  turnId: context.turnId,
                  traceId: context.traceId,
                  sessionId: context.sessionId,
                  generation: context.generation,
                  turnStartedAtMs: context.turnStartedAtMs,
                  chunkCreatedAtMs,
                  seq: 0,
                  final: true,
                  outOfBand: true,
                  thenRecord: true,
                });
              } else {
                // No ack cached (TTS still warming) — open the mic directly.
                notchWindow.safeSend(IPC.VOICE_TOGGLE, { trigger: "hands-free" });
              }
              break;
            case "stop":
              if (!preempted) interruptActiveVoice("wake-stop");
              break;
            case "stop-then-mic":
              if (!preempted) interruptActiveVoice("wake-barge-in");
              notchWindow.safeSend(IPC.VOICE_TOGGLE, { trigger: "hands-free" });
              break;
            case "stop-then-ask":
              if (!preempted) interruptActiveVoice("wake-barge-in");
              beginInputTrace();
              void voiceSession.handleUtterance(action.text!, {
                outOfBand: true,
              });
              break;
          }
        } catch (e) {
          console.log("[VOICE] wake transcribe failed:", String(e));
        } finally {
          wakeInFlight = false;
        }
      },
    );

    // Barge-in: abort an in-flight brain turn and return the renderer to idle.
    // No explicit pipeline abort here: killing the brain rejects the in-flight
    // askStream, whose catch aborts its SpeechTurn; STOP_SPEAKING clears
    // renderer playback immediately as the parallel safeguard.
    ipcMain.on(IPC.VOICE_ABORT, (_event: unknown, value: unknown) => {
      const preserveCapture =
        !!value &&
        typeof value === "object" &&
        (value as { preserveCapture?: unknown }).preserveCapture === true;
      console.log("[VOICE] abort (barge-in)");
      interruptActiveVoice("barge-in", { preserveCapture });
    });
    app.once("before-quit", () => {
      clearInterval(profileProbeTimer);
      ipcMain.removeListener(IPC.VOICE_DIAGNOSTICS_AUDIO, voiceRolloutAudioHandler);
      ipcMain.removeListener(IPC.VOICE_BEHAVIOR_EVENT, voiceBehaviorHandler);
      unregisterOpenAiValidator();
      unregisterGeminiValidator();
      unregisterNvidiaValidator();
      voiceBrain.dispose();
      providerRegistry.dispose();
      conversationManager.dispose();
      voiceV3ShadowShuttingDown = true;
      void syncVoiceV3ShadowRuntime();
      voiceV3MediaShuttingDown = true;
      voiceV3ContinuousShuttingDown = true;
      publishVoiceV3DeviceCommand(
        voiceV3MediaPolicy.kill("application-before-quit"),
      );
      ipcMain.removeHandler(IPC.VOICE_V3_DEVICE_GET);
      ipcMain.removeHandler(IPC.VOICE_V3_PRIVACY_SET);
      ipcMain.removeHandler(IPC.VOICE_V3_KILL);
      ipcMain.removeListener(IPC.VOICE_V3_DEVICE_ACK, voiceV3DeviceAckHandler);
      ipcMain.removeListener(
        IPC.VOICE_V3_ACOUSTIC_EVIDENCE,
        voiceV3AcousticHandler,
      );
      ipcMain.removeListener(
        IPC.VOICE_V3_PLAYBACK_ACK,
        voiceV3PlaybackAckHandler,
      );
    });
  } catch (err) {
    audit.appError("voice core init failed", { error: String(err) });
  }

  // Re-hydrate the active Foxy alert on renderer mount. The notch window is
  // destroyed + recreated whenever it resizes (Windows transparent-window
  // limitation), which wipes renderer React state — so a pushed INTERACTION_SHOW
  // is lost across the recreate that setBubbleVisible(true) itself triggers.
  // The renderer pulls the active interaction here on mount, exactly as it
  // re-fetches the permission queue, so the bubble survives the recreate.
  ipcMain.handle(
    IPC.INTERACTION_GET_ACTIVE,
    () => foxyInteractionChannel?.getActive() ?? null,
  );

  // Agent runtime — scheduler/agent-loop. init() is internally defensive and
  // off by default (no jobs unless the user enables auto-sync), so it can never
  // destabilise startup.
  agentRuntime.init();

  // Usage tracking — initialise after notchWindow exists so usageStore can push IPC
  const win = notchWindow.getWindow();
  if (win) {
    usageStore.init(win).catch((err) => {
      audit.appError("UsageStore init failed", { error: String(err) });
    });
  }

  // Restart usage polling when session activity changes (active ↔ idle rate switch)
  sessionStore.onChange(() => usageStore.restartPolling());

  // Cleanup on quit
  app.on("before-quit", () => {
    audit.appEvent("before-quit fired — cleaning up");
    usageStore.destroy();
    destroyTray();
    unregisterGlobalShortcuts();
    audit.close();
  });

  audit.appEvent("Startup sequence complete");
});

async function loadMascotWithBundledFallback(): Promise<void> {
  const assetsDir = path.join(__dirname, "..", "..", "..", "assets");
  const bundledMascots = [
    { file: "stitch-gemini-3d.json", label: "Stitch" },
    { file: "sprouty.json", label: "Sprouty" },
    { file: "jackson.json", label: "Jackson" },
    { file: "Neko.json", label: "Neko" },
    { file: "Otto.json", label: "Otto" },
    { file: "Maya.json", label: "Maya" },
    { file: "Gloop.json", label: "Gloop" },
    { file: "Clippy.json", label: "Clippy" },
    { file: "Bubbles.json", label: "Bubbles" },
  ];

  const existingMascots = mascotStore.listMascots();
  const existingNames = new Set(existingMascots.map((m) => m.name));
  audit.mascot("loadMascotWithBundledFallback", {
    existingCount: existingMascots.length,
    existingNames: [...existingNames],
  });

  // Determine which bundled mascots are missing and need importing.
  // We peek into each JSON to read its declared `name` so we match the
  // same key the mascot store uses, regardless of the file name casing.
  const toImport: Array<{ file: string; label: string; filePath: string }> = [];
  for (const { file, label } of bundledMascots) {
    const filePath = path.join(assetsDir, file);
    if (!fs.existsSync(filePath)) {
      audit.mascot(`Bundled mascot file not found: ${label}`, { filePath });
      continue;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      const declaredName = raw.name || label;
      if (existingNames.has(declaredName)) {
        audit.mascot(`Bundled mascot already imported: ${label}`, {
          name: declaredName,
        });
        continue;
      }
      toImport.push({ file, label, filePath });
    } catch (err: any) {
      audit.appError(`Failed to read bundled mascot ${label}`, {
        error: err.message,
      });
    }
  }
  audit.mascot("Bundled mascots to import", {
    count: toImport.length,
    labels: toImport.map((m) => m.label),
  });

  // If user already has mascots, restore their saved preference immediately
  // while new bundled mascots import in the background.
  const hasExisting = existingMascots.some((m) => m.name !== "default");
  if (hasExisting) {
    const activeName = mascotStore.getActiveMascotName();
    const active = mascotStore.getActiveMascot();
    audit.mascot("Restoring saved mascot preference", {
      savedName: activeName,
      resolvedName: active.name,
    });
    mascotEngine.loadConfig(active);
  } else if (toImport.length > 0) {
    // First run: load the first bundled mascot immediately from remote URLs
    // so something is visible while background caching happens.
    const primary = toImport[0];
    try {
      const rawJson = JSON.parse(fs.readFileSync(primary.filePath, "utf-8"));
      mascotEngine.loadConfig(rawJson);
      audit.mascot("Primary mascot loaded (remote URLs)", {
        name: rawJson.name,
      });
    } catch (err: any) {
      audit.appError("Failed to load primary mascot", { error: err.message });
    }
  } else {
    // Nothing to import and nothing in store — use default emoji
    audit.mascot("Falling back to default emoji mascot");
    mascotEngine.loadConfig(mascotStore.getActiveMascot());
    return;
  }

  // Import missing bundled mascots in background (caches remote assets locally)
  for (const { file, label, filePath } of toImport) {
    mascotStore
      .importFromFile(filePath)
      .then((cachedConfig) => {
        audit.mascot(`Bundled mascot imported + cached: ${label}`, {
          name: cachedConfig.name,
        });
        // If this is the primary mascot on first run, reload with cached assets
        if (!hasExisting && file === toImport[0].file) {
          mascotStore.setActiveMascot(cachedConfig.name);
          mascotEngine.loadConfig(cachedConfig);
          audit.mascot("Primary mascot reloaded with cached local assets", {
            name: cachedConfig.name,
          });
        }
      })
      .catch((err) => {
        audit.appError(`Import failed for ${label}`, { error: err.message });
      });
  }
}

function handleNotificationEvent(_event: any): void {
  // Notification events are informational — they do NOT set alert state.
  // Only PermissionRequest events should trigger "Needs Attention" (via permissionManager).
  // Setting isAlert here caused random flicker when Claude Code fires Notification
  // events during normal operation (typing, processing, etc.).
  // The permissionManager.onChange handler already sets isAlert when permissions arrive.
}

async function initHookSystem(): Promise<void> {
  try {
    audit.hook("Starting HTTP hook server...");
    const port = await hookHttpServer.start();
    settingsManager.set("httpPort", port);
    audit.hook("HTTP hook server started", { port });

    // Install hooks for all enabled CLI integrations
    hookManager.installAll(port);
    audit.hook("hookManager.installAll completed", { port });

    // Cache the most recent PreToolUse tool_use_id per session.
    // PermissionRequest hook events arrive WITHOUT tool_use_id, but the
    // PreToolUse that precedes them does carry it. We store it here so we
    // can inject it into the PermissionRequest and later match the
    // PostToolUse event to auto-dismiss the stale Foxy alert.
    const lastPreToolUseId = new Map<string, string>();

    // Route hook events
    hookHttpServer.on("hookEvent", (event: any) => {
      const eventType = event.hook_event_name;
      audit.hook("hookEvent received", {
        eventType,
        sessionId: event.session_id,
        toolName: event.tool_name,
        tool_use_id: event.tool_use_id ?? null,
        cwd: event.cwd,
      });

      // Auto-create/update session from hook event (multi-session tracking)
      // This updates session status and triggers sessionStore.onChange → mascot engine
      if (event.session_id) {
        sessionStore.processHookEvent(event);
        // When a session ends, clear its explicit model override and cached tool id
        if (eventType === HookEventType.SessionEnd) {
          sessionModels.delete(event.session_id);
          lastPreToolUseId.delete(event.session_id);
          recomputeModel();
        }
      }

      // Notification store + mascot event trigger
      notificationStore.addFromHookEvent(event);
      if (eventType) mascotEngine.triggerEvent(eventType);

      // When a work event arrives after alert, clear the alert state
      // (but DON'T clear real PermissionRequest permissions — those resolve via HTTP)
      const alertButNoPermissions =
        mascotEngine.getState().inputs["claudeCode::isAlert"] === true &&
        !permissionManager.hasPending();
      if (alertButNoPermissions && eventType !== HookEventType.Notification) {
        mascotEngine.setSystemInputs({ isAlert: false });
      }

      // Handle thinking/compacting state (not tracked per-session in session store)
      switch (eventType) {
        case HookEventType.UserPromptSubmit:
          // User submitted a prompt — Claude is now "thinking" (generating response).
          // Refresh usage immediately so the model label appears during the thinking
          // phase (before any tool calls flush a JSONL entry for this session).
          mascotEngine.setSystemInputs({ isCompacting: true });
          usageStore.refresh().catch(() => {});
          break;
        case HookEventType.PreToolUse:
          // Tool use starting — Claude is now "working", no longer just thinking
          mascotEngine.setSystemInputs({ isCompacting: false });
          // Cache tool_use_id so we can inject it into the upcoming
          // PermissionRequest event (which arrives without it).
          if (event.tool_use_id && event.session_id) {
            lastPreToolUseId.set(event.session_id, event.tool_use_id);
          }
          break;
        case HookEventType.AssistantResponse:
          // Response complete — clear thinking state
          mascotEngine.setSystemInputs({ isCompacting: false });
          break;
        case HookEventType.PreCompact:
          mascotEngine.setSystemInputs({ isCompacting: true });
          break;
        case HookEventType.PostCompact:
          mascotEngine.setSystemInputs({ isCompacting: false });
          break;
        case HookEventType.Stop:
        case HookEventType.StopFailure:
        case HookEventType.SessionEnd:
          // Session ended — clear the Thinking flag so the mascot can
          // transition back to Idle (Thinking→Idle requires isCompacting=false).
          // Without this, a prompt that ends without tool use leaves the
          // mascot stuck in Thinking forever.
          mascotEngine.setSystemInputs({ isCompacting: false });
        // Fall through to trigger usage refresh below.
        // eslint-disable-next-line no-fallthrough
        case HookEventType.PostToolUse:
        case HookEventType.PostToolUseFailure:
          // Tool just ran — if there's a Foxy permission alert still pending
          // for this tool_use_id, the user approved via Claude Code's own UI
          // (not through Foxy). Dismiss the stale alert now.
          audit.perm("PostToolUse dismiss attempt", {
            tool_use_id: event.tool_use_id ?? null,
            queueLength: permissionManager.getQueue().length,
            queueToolUseIds: permissionManager
              .getQueue()
              .map((p) => p.tool_use_id),
          });
          if (event.tool_use_id) {
            const dismissed = permissionManager.dismissByToolUseId(
              event.tool_use_id,
            );
            audit.perm("PostToolUse dismissByToolUseId result", {
              dismissed,
              tool_use_id: event.tool_use_id,
            });
          }
          // A response or tool use just completed — the JSONL entry for this
          // call is now on disk. Refresh immediately so model changes (e.g.
          // switching from Haiku → Sonnet mid-session) appear within seconds
          // rather than waiting for the next 30 s polling tick.
          usageStore.refresh().catch(() => {});
          break;
        case HookEventType.Notification:
          handleNotificationEvent(event);
          break;
      }

      notchWindow.safeSend(IPC.HOOK_EVENT, event);
    });

    // Permission requests (blocking — from PermissionRequest hook)
    hookHttpServer.on("permissionRequest", (event: any, resolve: any) => {
      // Claude Code's PermissionRequest payload omits tool_use_id.
      // Recover it from the PreToolUse we cached for this session so
      // PostToolUse can dismiss the stale alert by ID.
      if (!event.tool_use_id && event.session_id) {
        const cached = lastPreToolUseId.get(event.session_id);
        if (cached) event.tool_use_id = cached;
      }

      audit.perm("PermissionRequest received from hook", {
        toolName: event.tool_name,
        sessionId: event.session_id,
        tool_use_id: event.tool_use_id ?? null,
        cwd: event.cwd,
      });

      // Look up project name from session store (if session was auto-created)
      const sessions = sessionStore.getSessions();
      const matchedSession = sessions.find(
        (s) => s.projectPath === event.cwd || s.workingDirectory === event.cwd,
      );
      const projectName = matchedSession?.projectName;

      const permission = permissionManager.addPermission(
        event,
        resolve,
        projectName,
      );
      if (permission) {
        audit.perm("Permission queued", {
          id: permission.id,
          toolName: permission.toolName,
          projectName: permission.projectName,
        });
        mascotEngine.setSystemInputs({ isAlert: true, isWorking: false });
      } else {
        audit.perm("Permission duplicate — skipped");
      }
    });

    // Permission resolved externally (user clicked Allow in Claude Code's own UI)
    hookHttpServer.on(
      "permissionExternallyResolved",
      (toolUseId: string, sessionId: string) => {
        const dismissed = permissionManager.dismissByToolUseId(toolUseId);
        audit.perm("Permission externally resolved by Claude Code UI", {
          toolUseId,
          sessionId,
          dismissed,
        });
      },
    );

    // Mascot input from HTTP
    hookHttpServer.on(
      "mascotInput",
      (name: string, value: boolean | number) => {
        mascotEngine.setInput(name, value);
      },
    );

    // Model override from /model endpoint or hook event auto-detection
    hookHttpServer.on(
      "modelOverride",
      ({ model, sessionId }: { model: string | null; sessionId?: string }) => {
        const display = model ? formatModelName(model) : null;
        if (sessionId) {
          if (display) {
            sessionModels.set(sessionId, display);
          } else {
            sessionModels.delete(sessionId);
          }
        } else {
          // No session_id: treat as global default override
          defaultModel = display;
        }
        recomputeModel();
        audit.hook("modelOverride", { model, sessionId, display });
      },
    );

    // Mascot install from web
    hookHttpServer.on("mascotInstall", async (raw: any) => {
      try {
        let config;
        if (raw.collection && Array.isArray(raw.items)) {
          config = await mascotStore.importMaskoCollection(raw);
        } else {
          config = await mascotStore.importMascot(raw);
        }
        mascotEngine.loadConfig(config);
      } catch (err) {
        console.error("[Main] Mascot install failed:", err);
      }
    });

    audit.hook("Hook system fully initialized", { port });
  } catch (err: any) {
    audit.appError("Hook system init FAILED", { error: err.message });
  }
}

app.on("will-quit", () => {
  unregisterGlobalShortcuts();
  hookHttpServer.stop();
  mascotEngine.stop();
});

app.on("window-all-closed", () => {
  // Don't quit — we live in the tray
});

process.on("uncaughtException", (err) => {
  audit.appError("UNCAUGHT EXCEPTION", {
    message: err.message,
    stack: err.stack,
  });
  console.error("[Main] UNCAUGHT EXCEPTION:", err);
});

process.on("unhandledRejection", (reason: any) => {
  audit.appError("UNHANDLED REJECTION", {
    message: reason?.message || String(reason),
    stack: reason?.stack,
  });
  console.error("[Main] UNHANDLED REJECTION:", reason);
});
