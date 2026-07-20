import { ipcMain } from "electron";
import { IPC } from "../shared/ipc-channels";
import { settingsManager } from "./settings-manager";
import { CliProvider, PermissionAction } from "../shared/types";
import { hookManager } from "./hooks/hook-manager";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { notchWindow } from "./notch-window";
import { usageStore } from "./usage/usage-store";
import { agentConnectorService } from "./agent/connector-service";
import { interactionBroker } from "./interaction";
import { getVoiceProviderService } from "./agent/voice/voice-provider-runtime";
import { getVoiceDiagnostics } from "./agent/voice/observability";
import {
  LlmProviderSettingsValidationError,
  validateLlmProviderSettings,
} from "../shared/llm-provider-settings";
import { NVIDIA_MODEL_CATALOG } from "./agent/llm/providers/nvidia-model-catalog";

async function safeVoiceProviderIpc<T>(operation: () => T | Promise<T>) {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    const known = error instanceof Error &&
      (error.name === "VoiceCredentialStoreError" ||
        error.name === "VoiceProviderSettingsValidationError" ||
        error.name === "LlmProviderSettingsValidationError");
    return {
      ok: false,
      error: known ? error.message : "Voice provider operation failed",
    };
  }
}

export function registerIpcHandlers(): void {
  // --- Window size info ---
  ipcMain.handle(IPC.WINDOW_SIZE_INFO, () => notchWindow.getSizeInfo());
  ipcMain.on(
    IPC.WINDOW_SET_BUBBLE_EXPANDED,
    (_e, expanded: boolean, hintLength?: number) => {
      let contentLength = 0;
      if (expanded) {
        const top = permissionManager.getQueue()[0];
        if (top) {
          // Permission bubble: size to the tool-input length.
          contentLength = JSON.stringify(top.toolInput ?? {}).length;
        } else if (typeof hintLength === "number") {
          // Agent bubble (no permission): the renderer knows its own content
          // length, since main doesn't hold the interaction body.
          contentLength = hintLength;
        }
      }
      notchWindow.setBubbleExpanded(expanded, contentLength);
    },
  );

  // --- Settings ---
  ipcMain.handle(IPC.SETTINGS_GET, () => settingsManager.getAll());

  ipcMain.on(IPC.SETTINGS_SET, (_e, key: string, value: unknown) => {
    settingsManager.setFromRenderer(key, value);
  });

  // --- Privileged voice provider configuration and credential profiles ---
  ipcMain.handle(IPC.VOICE_PROVIDER_STATUS, () =>
    safeVoiceProviderIpc(() => ({
      ...getVoiceProviderService().getStatus(),
      featureFlags: {
        cloudTts: settingsManager.get("voiceFeatureFlags").cloudTts,
        unifiedSpeaker: settingsManager.get("voiceFeatureFlags").unifiedSpeaker,
      },
      diagnostics: getVoiceDiagnostics().snapshot(),
    })),
  );
  const llmStatus = () => {
    const settings = settingsManager.get("llmProviders");
    const profiles = getVoiceProviderService().listProfiles()
      .filter((profile) => profile.kinds.includes("llm"));
    const selected = profiles.find((profile) => profile.profileId === settings.nvidiaProfileId);
    const nvidiaActive = settings.preference === "nvidia" &&
      settings.allowCloudPromptData && selected?.providerId === "nvidia" &&
      selected.validationStatus === "valid";
    return {
      settings,
      profiles,
      models: NVIDIA_MODEL_CATALOG.map((model) => ({ ...model })),
      active: nvidiaActive
        ? { providerId: "nvidia", model: settings.defaultNvidiaModel, degraded: false }
        : { providerId: "claude-cli", model: "sonnet", degraded: settings.preference === "nvidia" },
    };
  };
  ipcMain.handle(IPC.LLM_PROVIDER_STATUS, () => safeVoiceProviderIpc(llmStatus));
  ipcMain.handle(IPC.LLM_PROVIDER_SETTINGS_UPDATE, (_e, value: unknown) =>
    safeVoiceProviderIpc(() => {
      const validated = validateLlmProviderSettings(value);
      if (validated.nvidiaProfileId) {
        const profile = getVoiceProviderService().listProfiles().find(
          (candidate) => candidate.profileId === validated.nvidiaProfileId &&
            candidate.providerId === "nvidia" && candidate.kinds.includes("llm"),
        );
        if (!profile) throw new LlmProviderSettingsValidationError(
          "nvidiaProfileId", "must reference an NVIDIA LLM profile",
        );
      }
      if (validated.preference === "nvidia" &&
          (!validated.nvidiaProfileId || !validated.allowCloudPromptData))
        throw new LlmProviderSettingsValidationError(
          "preference", "NVIDIA requires a profile and cloud prompt consent",
        );
      settingsManager.set("llmProviders", validated);
      return llmStatus();
    }),
  );
  ipcMain.handle(IPC.VOICE_PROVIDER_SETTINGS_UPDATE, (_e, value: unknown) =>
    safeVoiceProviderIpc(() => getVoiceProviderService().updateSettings(value)),
  );
  ipcMain.handle(IPC.VOICE_PROVIDER_SETTINGS_RESET, () =>
    safeVoiceProviderIpc(() => getVoiceProviderService().resetSettings()),
  );
  ipcMain.handle(
    IPC.VOICE_CLOUD_TTS_ENABLED_UPDATE,
    (_e, enabled: unknown) =>
      safeVoiceProviderIpc(() => {
        if (typeof enabled !== "boolean")
          throw new Error("Invalid cloud TTS rollout request");
        const flags = settingsManager.get("voiceFeatureFlags");
        const next = {
          ...flags,
          cloudTts: enabled,
          unifiedSpeaker: enabled ? true : flags.unifiedSpeaker,
        };
        settingsManager.set("voiceFeatureFlags", next);
        return { cloudTts: next.cloudTts, unifiedSpeaker: next.unifiedSpeaker };
      }),
  );
  ipcMain.handle(IPC.VOICE_PROFILE_LIST, () =>
    safeVoiceProviderIpc(() => getVoiceProviderService().listProfiles()),
  );
  ipcMain.handle(IPC.VOICE_PROFILE_CREATE, (_e, value: unknown) =>
    safeVoiceProviderIpc(() => getVoiceProviderService().createProfile(value as never)),
  );
  ipcMain.handle(
    IPC.VOICE_PROFILE_UPDATE,
    (_e, profileId: unknown, value: unknown) =>
      safeVoiceProviderIpc(() =>
        getVoiceProviderService().updateProfile(profileId as string, value as never),
      ),
  );
  ipcMain.handle(
    IPC.VOICE_PROFILE_ROTATE,
    (_e, profileId: unknown, credential: unknown) =>
      safeVoiceProviderIpc(() =>
        getVoiceProviderService().rotateCredential(profileId as string, credential),
      ),
  );
  ipcMain.handle(IPC.VOICE_PROFILE_DELETE, (_e, profileId: unknown) =>
    safeVoiceProviderIpc(() => {
      const deleted = getVoiceProviderService().deleteProfile(profileId as string);
      const settings = settingsManager.get("llmProviders");
      if (settings.nvidiaProfileId === profileId) {
        settingsManager.set("llmProviders", {
          ...settings,
          preference: "claude-cli",
          nvidiaProfileId: undefined,
          allowCloudPromptData: false,
        });
      }
      return deleted;
    }),
  );
  ipcMain.handle(IPC.VOICE_PROFILE_TEST, (_e, profileId: unknown) =>
    safeVoiceProviderIpc(() =>
      getVoiceProviderService().testProfile(profileId as string),
    ),
  );
  ipcMain.handle(IPC.VOICE_DIAGNOSTICS_MODE, (_e, enabled: unknown) =>
    safeVoiceProviderIpc(() => {
      if (typeof enabled !== "boolean") throw new Error("Invalid diagnostics request");
      const diagnostics = getVoiceDiagnostics();
      if (enabled) diagnostics.enableDiagnosticMode(true);
      else diagnostics.disableDiagnosticMode();
      return diagnostics.snapshot();
    }),
  );
  ipcMain.on(IPC.VOICE_DIAGNOSTICS_AUDIO, (_e, value: unknown) => {
    if (!value || typeof value !== "object") return;
    const input = value as Record<string, unknown>;
    const mode = input.duplexMode;
    getVoiceDiagnostics().recordAudio({
      duplexMode:
        mode === "full" || mode === "command" || mode === "half"
          ? mode
          : undefined,
      duplexReason:
        typeof input.duplexReason === "string" ? input.duplexReason.slice(0, 180) : undefined,
      deviceLabel:
        typeof input.deviceLabel === "string" ? input.deviceLabel.slice(0, 80) : undefined,
      inputRouting:
        input.inputRouting === "system-default" ||
        input.inputRouting === "paired-output-group" ||
        input.inputRouting === "paired-output-label"
          ? input.inputRouting
          : undefined,
      echoCancellation:
        typeof input.echoCancellation === "boolean" ? input.echoCancellation : undefined,
      headset: typeof input.headset === "boolean" ? input.headset : undefined,
      vadState: typeof input.vadState === "string" ? input.vadState.slice(0, 40) : undefined,
      speakerUnderrun: input.speakerUnderrun === true,
    });
  });

  // --- Hooks ---
  ipcMain.handle(IPC.HOOK_INSTALL, (_e, providerId?: string) => {
    const port = settingsManager.get("httpPort");
    const id = (providerId as CliProvider) || CliProvider.ClaudeCode;
    const success = hookManager.install(id, port);
    const integrations = settingsManager.get("integrations");
    if (integrations[id]) {
      integrations[id].installed = success;
      settingsManager.set("integrations", integrations);
    }
    return { success };
  });

  ipcMain.handle(IPC.HOOK_UNINSTALL, (_e, providerId?: string) => {
    const id = (providerId as CliProvider) || CliProvider.ClaudeCode;
    const success = hookManager.uninstall(id);
    const integrations = settingsManager.get("integrations");
    if (integrations[id]) {
      integrations[id].installed = !success;
      settingsManager.set("integrations", integrations);
    }
    return { success };
  });

  ipcMain.handle(IPC.HOOK_INSTALL_STATUS, (_e, providerId?: string) => {
    if (providerId) {
      return hookManager.getStatus(providerId as CliProvider);
    }
    return hookManager.getAllStatuses();
  });

  // --- Permissions ---
  ipcMain.handle(IPC.PERMISSION_LIST, () => ({
    queue: permissionManager.getQueue(),
    selectedIndex: permissionManager.getSelectedIndex(),
  }));

  ipcMain.handle(
    IPC.PERMISSION_ACTION,
    (_e, id: string, action: string, output?: any) => {
      switch (action) {
        case PermissionAction.Approve:
          return permissionManager.approve(id, output);
        case PermissionAction.Deny:
          return permissionManager.deny(id);
        case PermissionAction.Defer:
          return permissionManager.defer(id);
        default:
          return false;
      }
    },
  );

  ipcMain.on(IPC.PERMISSION_SELECT, (_e, index: number) => {
    permissionManager.selectByIndex(index);
  });

  // --- Notifications ---
  ipcMain.handle(IPC.NOTIFICATION_LIST, () => notificationStore.getAll());
  ipcMain.handle(IPC.NOTIFICATION_UNREAD_COUNT, () =>
    notificationStore.getUnreadCount(),
  );

  ipcMain.on(IPC.NOTIFICATION_MARK_READ, (_e, id: string) => {
    notificationStore.markRead(id);
  });

  ipcMain.on(IPC.NOTIFICATION_CLEAR_ALL, () => {
    notificationStore.clearAll();
  });

  // Open a prep artifact (.md) in the OS default app.
  ipcMain.handle(IPC.AGENT_OPEN_FILE, async (_e, filePath: string) => {
    const { shell } = await import("electron");
    const err = await shell.openPath(filePath);
    return { ok: !err, error: err || undefined };
  });

  // User answered a Foxy bubble alert → settle the broker request (resolve for
  // ask/confirm; dismiss clears present-style alerts). Both are idempotent.
  ipcMain.handle(
    IPC.INTERACTION_RESOLVE,
    (_e, id: string, choiceId: string) => {
      interactionBroker.resolve(id, choiceId);
      interactionBroker.dismiss(id);
      return { ok: true };
    },
  );

  // Mockup: exercise the before→after meeting-prep alert flow without a real
  // meeting or LLM call — so the bubble UX can be validated end to end.
  ipcMain.handle(IPC.AGENT_TEST_PREP_ALERT, async () => {
    const yes = await interactionBroker.confirm({
      title: "Meeting prep",
      speakable: "Prepare for the demo standup at 3 PM?",
      body: "[mockup] India Standup · today 3:00 PM\nPrepare a briefing now?",
      source: "meeting-prep",
      timeoutMs: 120_000,
      defaultValue: false,
    });
    if (!yes) {
      interactionBroker.present({
        title: "Meeting prep skipped",
        speakable: "Okay, I'll skip prep.",
        body: "[mockup] Skipped prep for India Standup.",
        source: "meeting-prep",
      });
      return { ok: true, prepared: false };
    }
    await new Promise((r) => setTimeout(r, 1200)); // simulate research
    let link: string | undefined;
    try {
      const fs = require("fs") as typeof import("fs");
      const path = require("path") as typeof import("path");
      const dir = agentConnectorService.getPrepFolder();
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      link = path.join(dir, "MOCKUP_demo-standup.md");
      fs.writeFileSync(
        link,
        "# [Mockup] India Standup\n\n- **When:** today 3:00 PM\n- **Confidence:** high (mock)\n\n## Brief\nThis is a mock prep written to demonstrate the alert + file-link flow.\n",
        "utf-8",
      );
    } catch {
      /* mock file is best-effort */
    }
    interactionBroker.present({
      title: "Prep ready: India Standup",
      speakable: "India Standup prep is ready.",
      body: "India Standup · today 3:00 PM\n\nSprint status review. 4 attendees. You own the deploy update — be ready to summarise the rollout and any blockers. Open the full prep for the grounded briefing.",
      source: "meeting-prep",
      link,
    });
    return { ok: true, prepared: true };
  });

  // --- Mascot ---
  ipcMain.handle(IPC.MASCOT_STATE, () => mascotEngine.getState());
  ipcMain.handle(IPC.MASCOT_CONFIG_LIST, () => mascotStore.listMascots());

  ipcMain.on(IPC.MASCOT_CONFIG_SET, (_e, name: string) => {
    if (mascotStore.setActiveMascot(name)) {
      mascotEngine.loadConfig(mascotStore.getActiveMascot());
    }
  });

  ipcMain.on(IPC.MASCOT_INPUT, (_e, name: string, value: boolean | number) => {
    mascotEngine.setInput(name, value);
  });

  ipcMain.on(IPC.MASCOT_CLICKED, () => {
    mascotEngine.setClicked();
  });

  ipcMain.on(IPC.MASCOT_HOVER, (_e, isOver: boolean) => {
    mascotEngine.setMouseOver(isOver);
  });

  ipcMain.handle(IPC.MASCOT_IMPORT_JSON, async (_e, jsonString: string) => {
    try {
      const config = await mascotStore.importFromJson(jsonString);
      mascotEngine.loadConfig(config);
      return { success: true, name: config.name };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle(IPC.MASCOT_IMPORT_FILE, async (_e, filePath: string) => {
    try {
      const config = await mascotStore.importFromFile(filePath);
      mascotEngine.loadConfig(config);
      return { success: true, name: config.name };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle(IPC.MASCOT_REMOVE, (_e, name: string) => {
    const removed = mascotStore.removeMascot(name);
    if (removed) mascotEngine.loadConfig(mascotStore.getActiveMascot());
    return { success: removed };
  });

  // --- Usage tracking ---
  ipcMain.handle(IPC.USAGE_GET_STATE, () => usageStore.getState());
  ipcMain.handle(IPC.USAGE_GET_SETTINGS, () => usageStore.getSettings());

  ipcMain.handle(IPC.USAGE_REFRESH, async () => {
    await usageStore.refresh();
    return usageStore.getState();
  });

  ipcMain.on(IPC.USAGE_OPEN_PANEL, () => usageStore.openPanel());

  ipcMain.on(
    IPC.USAGE_SET_POLLING,
    (_e, enabled: boolean, intervalActive?: number, intervalIdle?: number) => {
      usageStore.setPolling(enabled, intervalActive, intervalIdle);
    },
  );

  ipcMain.on(IPC.USAGE_SET_BASELINE, (_e, mode: "auto" | number) => {
    usageStore.setBaseline(mode);
  });

  ipcMain.on(
    IPC.USAGE_SET_QUIET_HOURS,
    (_e, enabled: boolean, from?: string, to?: string) => {
      usageStore.setQuietHours(enabled, from, to);
    },
  );

  ipcMain.on(IPC.USAGE_SNOOZE, () => usageStore.snooze());
  ipcMain.on(IPC.USAGE_CLEAR_SNOOZE, () => usageStore.clearSnooze());
  ipcMain.on(IPC.USAGE_SET_SHOW, (_e, enabled: boolean) =>
    usageStore.setShowUsage(enabled),
  );
  ipcMain.on(IPC.USAGE_SET_SHOW_MODEL, (_e, enabled: boolean) =>
    usageStore.setShowModelInfo(enabled),
  );

  // --- Agent connectors ---
  ipcMain.handle(IPC.CONNECTOR_LIST, () =>
    agentConnectorService.listConnectors(),
  );
  ipcMain.handle(IPC.CONNECTOR_SIGN_IN, (_e, id: string) =>
    agentConnectorService.signIn(id),
  );
  ipcMain.handle(IPC.CONNECTOR_DISCONNECT, (_e, id: string, account: string) =>
    agentConnectorService.disconnect(id, account),
  );
  ipcMain.handle(
    IPC.CONNECTOR_SET_CONFIG,
    (_e, clientId: string, tenant: string) =>
      agentConnectorService.setMsGraphConfig(clientId, tenant),
  );
  ipcMain.handle(IPC.CONNECTOR_SYNC_CALENDAR, (_e, account: string) =>
    agentConnectorService.syncCalendar(account),
  );
  ipcMain.handle(
    IPC.CONNECTOR_SET_AUTO_SYNC,
    (_e, enabled: boolean, intervalMin: number) =>
      agentConnectorService.setAutoSync(enabled, intervalMin),
  );
}
