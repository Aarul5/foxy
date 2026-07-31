import { useState, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "./panel.css";
import {
  DEFAULT_VOICE_HOTKEY,
  displayVoiceHotkey,
} from "../shared/voice-hotkey";

declare global {
  interface Window {
    foxy: any;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtWhen(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

function EmptyState({ message }: { message: string }) {
  return <div className="empty-state">{message}</div>;
}

// ─── Lightweight, XSS-safe markdown (headings / **bold** / - bullets) ──────────
// Renders via React elements only (no dangerouslySetInnerHTML), so notification
// bodies — including LLM-generated prep briefs — are safe to display.

function inline(text: string, keyBase: string) {
  return text
    .split("**")
    .map((seg, i) =>
      i % 2 === 1 ? (
        <strong key={`${keyBase}-${i}`}>{seg}</strong>
      ) : (
        <span key={`${keyBase}-${i}`}>{seg}</span>
      ),
    );
}

function MarkdownLite({ text }: { text: string }) {
  const lines = (text || "").split(/\r?\n/);
  return (
    <div className="md-body">
      {lines.map((line, i) => {
        const k = `l${i}`;
        if (/^\s*$/.test(line)) return <div key={k} style={{ height: 6 }} />;
        const h = line.match(/^(#{1,3})\s+(.*)$/);
        if (h)
          return (
            <div key={k} className="md-h">
              {inline(h[2], k)}
            </div>
          );
        const li = line.match(/^\s*[-*]\s+(.*)$/);
        if (li)
          return (
            <div key={k} className="md-li">
              • {inline(li[1], k)}
            </div>
          );
        return <div key={k}>{inline(line, k)}</div>;
      })}
    </div>
  );
}

// ─── Connectors tab ─────────────────────────────────────────────────────────

interface ConnectorAccount {
  account: string;
  status: string;
  expiresAt: number | null;
  scopes: string[] | null;
}
interface ConnectorStatus {
  id: string;
  name: string;
  kind: "oauth" | "mcp";
  connected: boolean;
  accounts: ConnectorAccount[];
  detail: string;
  needsConfig?: boolean;
  config?: { clientId: string; tenant: string };
  autoSync?: { enabled: boolean; intervalMin: number };
  error?: string;
}

function ConnectorsTab() {
  const [list, setList] = useState<ConnectorStatus[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [tenant, setTenant] = useState("");
  const [configLoaded, setConfigLoaded] = useState(false);
  const [autoSync, setAutoSync] = useState(false);
  const [syncInterval, setSyncInterval] = useState(30);
  const load = useCallback(async () => {
    const l: ConnectorStatus[] = await window.foxy.connectorList();
    setList(l);
    if (!configLoaded) {
      const graph = l.find((c) => c.id === "msgraph-calendar");
      if (graph?.config) {
        setClientId(graph.config.clientId || "");
        setTenant(graph.config.tenant || "");
        if (graph.autoSync) {
          setAutoSync(graph.autoSync.enabled);
          setSyncInterval(graph.autoSync.intervalMin);
        }
        setConfigLoaded(true);
      }
    }
  }, [configLoaded]);

  useEffect(() => {
    if (window.foxy) load();
  }, [load]);

  const saveConfig = async () => {
    setBusy("config");
    setMsg(null);
    await window.foxy.connectorSetConfig(clientId, tenant);
    await load();
    setBusy(null);
    setMsg("Configuration saved.");
  };

  const connect = async (id: string) => {
    setBusy(id);
    setMsg("Opening your browser to sign in…");
    const r = await window.foxy.connectorSignIn(id);
    setMsg(r.ok ? `Connected as ${r.account}` : `Sign-in failed: ${r.error}`);
    await load();
    setBusy(null);
  };

  const disconnect = async (id: string, account: string) => {
    setBusy(id + account);
    await window.foxy.connectorDisconnect(id, account);
    await load();
    setBusy(null);
  };

  const saveAutoSync = async () => {
    setBusy("autosync");
    await window.foxy.connectorSetAutoSync(autoSync, syncInterval);
    await load();
    setBusy(null);
    setMsg(
      autoSync ? `Auto-sync on — every ${syncInterval} min.` : "Auto-sync off.",
    );
  };

  const syncCalendar = async (account: string) => {
    setBusy("sync");
    setMsg("Syncing your calendar…");
    const r = await window.foxy.connectorSyncCalendar(account);
    if (r.ok) {
      const next = (r.upcoming || [])
        .map(
          (u: { title: string | null; startAt: number | null }) =>
            `${u.title ?? "(untitled)"}${u.startAt ? " — " + new Date(u.startAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : ""}`,
        )
        .slice(0, 3)
        .join("; ");
      setMsg(
        `Synced ${r.total} meetings (${r.created} new, ${r.updated} updated).` +
          (next ? ` Next: ${next}` : ""),
      );
    } else {
      setMsg(`Sync failed: ${r.error}`);
    }
    setBusy(null);
  };

  if (!list) return <EmptyState message="Loading connectors…" />;

  const graph = list.find((c) => c.id === "msgraph-calendar");
  const mcp = list.filter((c) => c.kind === "mcp");

  return (
    <div className="tab-content settings-tab">
      {graph && (
        <div className="card">
          <div className="card-header">
            <span className="card-title">{graph.name}</span>
            <span
              className={`conn-pill ${graph.connected ? "ok" : graph.error ? "err" : "off"}`}
            >
              {graph.connected
                ? "Connected"
                : graph.error
                  ? "Unavailable"
                  : "Not connected"}
            </span>
          </div>
          <div className="card-hint">
            Outlook calendar for meeting prep. Sign in once with your Microsoft
            account — uses your Entra app registration; calendar read needs no
            admin consent.
          </div>
          {graph.error && (
            <div className="banner banner-error">{graph.error}</div>
          )}

          <div className="setting-row">
            <label>Client ID</label>
            <input
              className="text-input"
              value={clientId}
              placeholder="Entra application (client) id"
              onChange={(e) => setClientId(e.target.value)}
            />
          </div>
          <div className="setting-row">
            <label>Tenant</label>
            <input
              className="text-input"
              value={tenant}
              placeholder="organizations (or your tenant id)"
              onChange={(e) => setTenant(e.target.value)}
            />
          </div>
          <button
            className="btn-apply"
            disabled={busy === "config"}
            onClick={saveConfig}
          >
            Save config
          </button>

          {graph.accounts.length > 0 && (
            <div className="conn-accounts">
              {graph.accounts.map((a) => (
                <div key={a.account} className="conn-account-row">
                  <span className="conn-account">{a.account}</span>
                  <span className="dim">{a.status}</span>
                  <button
                    className="btn-secondary"
                    disabled={busy === graph.id + a.account}
                    onClick={() => disconnect(graph.id, a.account)}
                  >
                    Disconnect
                  </button>
                </div>
              ))}
            </div>
          )}

          <button
            className="btn-apply"
            style={{ marginTop: 8 }}
            disabled={!!busy || !clientId}
            onClick={() => connect(graph.id)}
          >
            {graph.connected ? "Reconnect / add account" : "Connect"}
          </button>
          {graph.connected && graph.accounts.length > 0 && (
            <button
              className="btn-secondary"
              style={{ marginTop: 8, marginLeft: 8 }}
              disabled={!!busy}
              onClick={() => syncCalendar(graph.accounts[0].account)}
            >
              {busy === "sync" ? "Syncing…" : "Sync calendar now"}
            </button>
          )}
          {!clientId && (
            <div className="warn-note">
              Enter and save a Client ID to enable Connect.
            </div>
          )}

          {graph.connected && (
            <div
              style={{
                marginTop: 12,
                borderTop: "1px solid #2d3148",
                paddingTop: 10,
              }}
            >
              <label className="setting-row">
                <input
                  type="checkbox"
                  checked={autoSync}
                  onChange={(e) => setAutoSync(e.target.checked)}
                />
                Auto-sync calendar
              </label>
              <div className="setting-row">
                <label>Every</label>
                <input
                  type="number"
                  className="num-input"
                  value={syncInterval}
                  min={1}
                  max={1440}
                  disabled={!autoSync}
                  onChange={(e) => setSyncInterval(Number(e.target.value))}
                />
                <label>minutes</label>
              </div>
              <button
                className="btn-apply"
                disabled={busy === "autosync"}
                onClick={saveAutoSync}
              >
                Apply
              </button>
            </div>
          )}
        </div>
      )}

      {msg && (
        <div className="card-hint" style={{ padding: "0 4px" }}>
          {msg}
        </div>
      )}

      <div className="card">
        <div className="card-title">Via Claude MCP</div>
        <div className="card-hint">
          These use your existing Claude MCP connectors — configured in Claude,
          not here.
        </div>
        {mcp.map((c) => (
          <div key={c.id} className="conn-account-row">
            <span className="conn-account">{c.name}</span>
            <span className="conn-pill ok">{c.detail}</span>
          </div>
        ))}
      </div>

      <div className="card">
        <div className="card-title">Developer</div>
        <div className="card-hint">
          Preview the meeting-prep alert flow (before → after) on the mascot,
          without a real meeting.
        </div>
        <button
          className="btn-secondary"
          onClick={() => window.foxy.testPrepAlert()}
        >
          Test prep alert (mockup)
        </button>
      </div>
    </div>
  );
}

// ─── Activity tab ─────────────────────────────────────────────────────────────

interface NotificationItem {
  id: string;
  type: string;
  priority: string;
  title: string;
  body: string;
  timestamp: number;
  read: boolean;
  color?: string;
  filePath?: string;
}

function ActivityTab() {
  const [items, setItems] = useState<NotificationItem[] | null>(null);

  const refresh = useCallback(() => {
    window.foxy
      .getNotifications()
      .then((list: NotificationItem[]) => setItems(list));
  }, []);

  useEffect(() => {
    if (!window.foxy) return;
    refresh();
    const unsub = window.foxy.onNotificationChanged(() => refresh());
    return unsub;
  }, [refresh]);

  if (!items) return <EmptyState message="Loading activity…" />;
  if (items.length === 0)
    return (
      <EmptyState message="No activity yet. Meeting prep and agent updates will appear here." />
    );

  return (
    <div className="tab-content">
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          marginBottom: 6,
        }}
      >
        <button
          className="btn-secondary"
          onClick={() => window.foxy.clearAllNotifications()}
        >
          Clear all
        </button>
      </div>
      {items.map((n) => (
        <div
          key={n.id}
          className="card"
          style={{
            cursor: n.read ? "default" : "pointer",
            opacity: n.read ? 0.75 : 1,
          }}
          onClick={() => !n.read && window.foxy.markNotificationRead(n.id)}
        >
          <div className="card-header">
            <span
              className="card-title"
              style={{ display: "flex", alignItems: "center", gap: 6 }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: n.color || "#6c63ff",
                  display: "inline-block",
                }}
              />
              {n.title}
              {!n.read && (
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: "#4f46e5",
                    display: "inline-block",
                  }}
                />
              )}
            </span>
            <span className="card-subtitle dim">{fmtWhen(n.timestamp)}</span>
          </div>
          {n.body && <MarkdownLite text={n.body} />}
          {n.filePath && (
            <button
              className="btn-secondary"
              style={{ marginTop: 8 }}
              onClick={(e) => {
                e.stopPropagation();
                window.foxy.openFile(n.filePath);
              }}
            >
              Open full prep ↗
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── App ──────────────────────────────────────────────────────────────────────

// ─── Testing tab — text drive (voice replica) ──────────────────────────────────

const TEST_PRESETS = [
  "Do I have any meetings today?",
  "Any new messages or replies for me in Slack?",
  "Find recent meeting notes for Nic and me in Notion.",
  "Hey Foxy, are you there?",
];

function TestingTab() {
  const [input, setInput] = useState("");
  const [speak, setSpeak] = useState(true);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<{ q: string; a: string }[]>([]);

  const run = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    setBusy(true);
    setLog((l) => [{ q, a: "…thinking" }, ...l]);
    const r = await window.foxy.voiceTextQuery(q, speak);
    setLog((l) =>
      l.map((e, i) => (i === 0 ? { q, a: r.ok ? r.text : `⚠ ${r.error}` } : e)),
    );
    setBusy(false);
  };

  return (
    <div className="tab-content settings-tab">
      <div className="card">
        <div className="card-title">Text drive (voice replica)</div>
        <div className="card-hint">
          Type or pick a command — it runs through Claude + your connectors,
          exactly like a spoken turn. The reply shows below
          {speak ? " and is spoken aloud" : ""}.
        </div>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={speak}
            onChange={(e) => setSpeak(e.target.checked)}
          />
          Speak the reply
        </label>
        {TEST_PRESETS.map((p) => (
          <button
            key={p}
            className="btn-secondary"
            style={{ display: "block", width: "100%", marginTop: 6 }}
            disabled={busy}
            onClick={() => run(p)}
          >
            {p}
          </button>
        ))}
        <div className="setting-row" style={{ marginTop: 10 }}>
          <input
            type="text"
            value={input}
            placeholder="Type a command…"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                run(input);
                setInput("");
              }
            }}
          />
          <button
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              run(input);
              setInput("");
            }}
          >
            Send
          </button>
        </div>
      </div>
      {log.map((e, i) => (
        <div className="card" key={i}>
          <div className="card-title">You: {e.q}</div>
          <div
            className="card-hint"
            style={{ whiteSpace: "pre-wrap", marginTop: 6 }}
          >
            {e.a}
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Voice tab ──────────────────────────────────────────────────────────────

const KOKORO_VOICES = [
  { id: "af_bella", label: "Bella — American female (expressive)" },
  { id: "af_heart", label: "Heart — American female (warm)" },
  { id: "af_nicole", label: "Nicole — American female (soft)" },
  { id: "am_michael", label: "Michael — American male" },
  { id: "am_fenrir", label: "Fenrir — American male (deep)" },
  { id: "bf_emma", label: "Emma — British female" },
  { id: "bm_george", label: "George — British male" },
];

type ProviderPreference = "local" | "cloud" | "auto";

interface VoiceProviderSettingsView {
  sttPreference: ProviderPreference;
  ttsPreference: ProviderPreference;
  localSttId: string;
  localTtsId: string;
  cloudSttProfileId?: string;
  cloudTtsProfileId?: string;
  allowCloudMicrophoneAudio: boolean;
  allowCloudAssistantText: boolean;
  allowAutomaticLocalFallback: boolean;
  allowAutomaticCloudFallback: boolean;
  preferredLanguage: string;
  preferredVoiceByProvider: Record<string, string>;
}

interface VoiceProfileView {
  profileId: string;
  providerId: string;
  kinds: Array<"stt" | "tts" | "llm">;
  label: string;
  endpoint?: string;
  region?: string;
  configured: true;
  credentialRevision: number;
  validationStatus: "untested" | "valid" | "invalid";
  validationReason?: string;
}

interface LlmProviderSettingsView {
  preference: "claude-cli" | "nvidia";
  nvidiaProfileId?: string;
  allowCloudPromptData: boolean;
  allowAutomaticClaudeFallback: boolean;
  autoModelRouting: boolean;
  allowNonCommercialModels: boolean;
  defaultNvidiaModel: string;
  modelByTask: Record<string, string>;
}

interface LlmProviderStatusView {
  settings: LlmProviderSettingsView;
  profiles: VoiceProfileView[];
  models: Array<{
    id: string;
    label: string;
    capabilities: string[];
    strengths: string[];
    latencyClass: string;
    licenseUse: string;
  }>;
  active: { providerId: string; model: string; degraded: boolean };
}

interface VoiceProviderStatusView {
  settings: VoiceProviderSettingsView;
  profiles: VoiceProfileView[];
  encryptionAvailable: boolean;
  featureFlags: {
    cloudTts: boolean;
    unifiedSpeaker: boolean;
  };
  capabilities: Array<{
    id: string;
    kind: "stt" | "tts";
    locality: "local" | "cloud";
    voices?: Array<{ id: string; locale?: string; styles?: string[] }>;
  }>;
  active: Array<{
    kind: "stt" | "tts";
    providerId: string;
    locality: "local" | "cloud";
    degraded: boolean;
    reason?: string;
  }>;
  diagnostics: {
    diagnosticMode: { active: boolean; expiresAtMs?: number };
    providers: Array<{
      providerId: string;
      kind: "stt" | "tts";
      locality: "local" | "cloud";
      runtimeState: string;
      circuitState: string;
      warm: boolean;
      healthState?: string;
      lastLatencyMs?: number;
      errorRate: number;
    }>;
    activeSelections: Array<{
      kind: "stt" | "tts";
      providerId: string;
      locality: "local" | "cloud";
      reason: string;
      fallbackReason?: string;
    }>;
    lastTurn?: {
      traceId: string;
      state?: string;
      spans: Array<{ stage: string; elapsedMs: number }>;
      cancellationReason?: string;
    };
    audio: {
      duplexMode: string;
      duplexReason?: string;
      deviceLabel?: string;
      inputRouting?: string;
      echoCancellation?: boolean;
      headset?: boolean;
      speakerUnderruns: number;
    };
    rollout?: {
      cohort: number;
      disabledFlags: string[];
      lastRollbackReason?: string;
    };
  };
}

interface ProviderIpcResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

function VoiceTab() {
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [v3ContinuousDefault, setV3ContinuousDefault] = useState(false);
  const [voiceHotkey, setVoiceHotkey] = useState(DEFAULT_VOICE_HOTKEY);
  const [ttsVoice, setTtsVoice] = useState("af_bella");
  const [ttsSpeed, setTtsSpeed] = useState(1.1);
  const [wakeEnabled, setWakeEnabled] = useState(false);
  const [greetEnabled, setGreetEnabled] = useState(true);
  const [autoStart, setAutoStart] = useState(false);
  const [providerStatus, setProviderStatus] =
    useState<VoiceProviderStatusView | null>(null);
  const [llmStatus, setLlmStatus] = useState<LlmProviderStatusView | null>(null);
  const [providerBusy, setProviderBusy] = useState<string | null>(null);
  const [providerMessage, setProviderMessage] = useState<string | null>(null);
  const [profileProviderId, setProfileProviderId] = useState("");
  const [profileLabel, setProfileLabel] = useState("");
  const [profileCredential, setProfileCredential] = useState("");
  const [profileEndpoint, setProfileEndpoint] = useState("");
  const [profileRegion, setProfileRegion] = useState("");
  const [profileKinds, setProfileKinds] = useState<Array<"stt" | "tts" | "llm">>([
    "stt",
    "tts",
  ]);
  const [rotateProfileId, setRotateProfileId] = useState("");
  const [rotatedCredential, setRotatedCredential] = useState("");

  const loadProviderStatus = useCallback(async () => {
    const [result, llmResult]: [
      ProviderIpcResult<VoiceProviderStatusView>,
      ProviderIpcResult<LlmProviderStatusView>,
    ] = await Promise.all([
      window.foxy.voiceProviderStatus(),
      window.foxy.llmProviderStatus(),
    ]);
    if (result.ok && result.value) {
      setProviderStatus(result.value);
    } else {
      setProviderMessage(result.error || "Unable to load voice provider status");
    }
    if (llmResult.ok && llmResult.value) setLlmStatus(llmResult.value);
  }, []);

  useEffect(() => {
    window.foxy?.getSettings().then((s: any) => {
      setVoiceEnabled(s?.voiceEnabled ?? false);
      setV3ContinuousDefault(
        s?.voiceFeatureFlags?.v3ContinuousMedia === true &&
          s?.voiceFeatureFlags?.v3SemanticTurn === true &&
          s?.voiceFeatureFlags?.v3ProviderEffects === true,
      );
      setVoiceHotkey(s?.voiceHotkey ?? DEFAULT_VOICE_HOTKEY);
      setTtsVoice(s?.voiceTtsVoice ?? "af_bella");
      setTtsSpeed(s?.voiceTtsSpeed ?? 1.1);
      setWakeEnabled(s?.voiceWakeEnabled ?? false);
      setGreetEnabled(s?.greetingEnabled ?? true);
    });
    window.foxy
      ?.autostartGet?.()
      .then((r: { enabled: boolean }) => setAutoStart(!!r?.enabled));
    void loadProviderStatus();
  }, [loadProviderStatus]);

  useEffect(() => {
    const timer = window.setInterval(() => void loadProviderStatus(), 2_000);
    return () => window.clearInterval(timer);
  }, [loadProviderStatus]);

  const toggleVoice = (next: boolean) => {
    setVoiceEnabled(next);
    window.foxy.voiceSetEnabled(next);
  };

  const saveProviderSettings = async (next: VoiceProviderSettingsView) => {
    setProviderBusy("settings");
    setProviderMessage(null);
    const result: ProviderIpcResult<VoiceProviderSettingsView> =
      await window.foxy.voiceProviderUpdateSettings(next);
    setProviderBusy(null);
    if (!result.ok) {
      setProviderMessage(result.error || "Provider settings were rejected");
      return;
    }
    await loadProviderStatus();
    setProviderMessage("Voice provider policy saved.");
  };

  const setProviderField = <K extends keyof VoiceProviderSettingsView>(
    field: K,
    value: VoiceProviderSettingsView[K],
  ) => {
    if (!providerStatus) return;
    void saveProviderSettings({ ...providerStatus.settings, [field]: value });
  };

  const saveLlmSettings = async (next: LlmProviderSettingsView) => {
    setProviderBusy("llm-settings");
    setProviderMessage(null);
    const result: ProviderIpcResult<LlmProviderStatusView> =
      await window.foxy.llmProviderUpdateSettings(next);
    setProviderBusy(null);
    if (!result.ok) {
      setProviderMessage(result.error || "Conversation provider settings were rejected");
      return;
    }
    setLlmStatus(result.value ?? null);
    setProviderMessage("Conversation provider policy saved.");
  };

  const setLlmField = <K extends keyof LlmProviderSettingsView>(
    field: K,
    value: LlmProviderSettingsView[K],
  ) => {
    if (llmStatus) void saveLlmSettings({ ...llmStatus.settings, [field]: value });
  };

  const createProfile = async () => {
    setProviderBusy("create");
    setProviderMessage(null);
    const result: ProviderIpcResult<VoiceProfileView> =
      await window.foxy.voiceProfileCreate({
        providerId: profileProviderId,
        label: profileLabel,
        kinds: profileKinds,
        credential: profileCredential,
        endpoint: profileEndpoint || undefined,
        region: profileRegion || undefined,
      });
    setProfileCredential("");
    setProviderBusy(null);
    if (!result.ok) {
      setProviderMessage(result.error || "Credential profile was rejected");
      return;
    }
    setProfileProviderId("");
    setProfileLabel("");
    setProfileEndpoint("");
    setProfileRegion("");
    await loadProviderStatus();
    setProviderMessage("Encrypted credential profile created.");
  };

  const testProfile = async (profileId: string) => {
    setProviderBusy(`test:${profileId}`);
    const result: ProviderIpcResult<{ ok: boolean; error?: string }> =
      await window.foxy.voiceProfileTest(profileId);
    setProviderBusy(null);
    await loadProviderStatus();
    setProviderMessage(
      result.ok && result.value?.ok
        ? "Credential profile validated."
        : result.value?.error || result.error || "Credential validation failed.",
    );
  };

  const deleteProfile = async (profileId: string) => {
    setProviderBusy(`delete:${profileId}`);
    const result: ProviderIpcResult<boolean> =
      await window.foxy.voiceProfileDelete(profileId);
    setProviderBusy(null);
    if (!result.ok) {
      setProviderMessage(result.error || "Profile deletion failed");
      return;
    }
    if (rotateProfileId === profileId) setRotateProfileId("");
    await loadProviderStatus();
    setProviderMessage("Profile deleted; affected cloud legs returned to local.");
  };

  const rotateCredential = async () => {
    if (!rotateProfileId) return;
    setProviderBusy("rotate");
    const result: ProviderIpcResult<VoiceProfileView> =
      await window.foxy.voiceProfileRotate(
        rotateProfileId,
        rotatedCredential,
      );
    setRotatedCredential("");
    setProviderBusy(null);
    if (!result.ok) {
      setProviderMessage(result.error || "Credential rotation failed");
      return;
    }
    await loadProviderStatus();
    setProviderMessage("Credential rotated; validate it before cloud use.");
  };

  const selectedCloudTtsProfile = providerStatus?.profiles.find(
    (profile) => profile.profileId === providerStatus.settings.cloudTtsProfileId,
  );
  const selectedCloudTtsProviderId =
    selectedCloudTtsProfile?.providerId === "google-gemini"
      ? "gemini-streaming-tts"
      : selectedCloudTtsProfile?.providerId === "openai"
        ? "openai-streaming-tts"
        : undefined;
  const selectedCloudTtsCapability = providerStatus?.capabilities.find(
    (capability) => capability.id === selectedCloudTtsProviderId,
  );

  return (
    <div className="tab-content settings-tab">
      <div className="card">
        <div className="card-title">Voice assistant</div>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={voiceEnabled}
            onChange={(e) => toggleVoice(e.target.checked)}
          />
          Enable voice (continuous conversation)
        </label>
        <div className="card-hint">
          When on, Foxy listens locally for conversational turns—no wake word
          is required. <strong>{displayVoiceHotkey(voiceHotkey)}</strong>{" "}
          re-engages the microphone after a pause or recovery. First use loads
          the speech model once.
        </div>
      </div>

      <div className="card">
        <div className="card-title">Hands-free & presence</div>
        {v3ContinuousDefault ? (
          <div className="card-hint">
            V3 continuous listening is active. “Hey Foxy” is optional address
            language, not a turn gate. Disable Voice to close and mute the
            microphone.
          </div>
        ) : (
          <>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={wakeEnabled}
                onChange={(e) => {
                  const v = e.target.checked;
                  setWakeEnabled(v);
                  window.foxy.setSetting("voiceWakeEnabled", v);
                }}
              />
              Legacy wake word — “Hey Foxy”
            </label>
            <div className="card-hint">
              Rollback mode only: starts a bounded turn when you say “Hey
              Foxy”.
            </div>
          </>
        )}
        <label className="setting-row">
          <input
            type="checkbox"
            checked={greetEnabled}
            onChange={(e) => {
              const v = e.target.checked;
              setGreetEnabled(v);
              window.foxy.setSetting("greetingEnabled", v);
            }}
          />
          Greet me on unlock (first of the day gets the brief)
        </label>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={autoStart}
            onChange={(e) => {
              const v = e.target.checked;
              setAutoStart(v);
              window.foxy
                .autostartSet(v)
                .then((r: { enabled: boolean }) => setAutoStart(!!r?.enabled));
            }}
          />
          Start Foxy at login
        </label>
        <div className="card-hint">
          In dev this registers the Electron binary; the packaged app registers
          itself.
        </div>
      </div>

      <div className="card">
        <div className="card-title">Brain rules</div>
        <div className="card-hint">
          Foxy loads FOXY-RULES.md into every question — data-source routing
          (calendar → Outlook, prep → Slack/Notion/ADO) and style rules. Edit it
          any time; changes apply from your next question, no restart.
        </div>
        <button
          className="btn-secondary"
          onClick={() => window.foxy.voiceRulesOpen()}
        >
          Edit voice rules
        </button>
      </div>

      <div className="card">
        <div className="card-title">Speech (TTS)</div>
        <label className="setting-row">
          Voice
          <select
            value={ttsVoice}
            onChange={(e) => {
              const v = e.target.value;
              setTtsVoice(v);
              window.foxy.setSetting("voiceTtsVoice", v);
            }}
          >
            {KOKORO_VOICES.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          Speed
          <input
            type="range"
            min="0.8"
            max="1.3"
            step="0.05"
            value={ttsSpeed}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              setTtsSpeed(v);
              window.foxy.setSetting("voiceTtsSpeed", v);
            }}
          />
          <span style={{ minWidth: 42, textAlign: "right" }}>
            {ttsSpeed.toFixed(2)}×
          </span>
        </label>
        <div className="card-hint">
          Natural local voice (Kokoro), generated on-device. Runs offline — no
          key or server needed.
        </div>
      </div>

      <div className="card">
        <div className="card-title">Hybrid voice providers</div>
        {!providerStatus ? (
          <div className="card-hint">Loading local and cloud provider policy…</div>
        ) : (
          <>
            <div className="provider-status-grid">
              {providerStatus.active.map((leg) => (
                <div className="provider-status" key={leg.kind}>
                  <strong>{leg.kind.toUpperCase()}</strong>
                  <span>{leg.providerId}</span>
                  <span className={`conn-pill ${leg.degraded ? "off" : "ok"}`}>
                    {leg.locality}{leg.degraded ? " · degraded" : ""}
                  </span>
                  {leg.reason && <span className="card-hint">{leg.reason}</span>}
                </div>
              ))}
            </div>
            <div className="provider-diagnostics">
              <div className="card-hint">
                Runtime diagnostics · duplex {providerStatus.diagnostics.audio.duplexMode}
                {providerStatus.diagnostics.audio.deviceLabel
                  ? ` · ${providerStatus.diagnostics.audio.deviceLabel}`
                  : ""}
                {providerStatus.diagnostics.audio.inputRouting
                  ? ` · mic ${providerStatus.diagnostics.audio.inputRouting}`
                  : ""}
                {providerStatus.diagnostics.audio.echoCancellation !== undefined
                  ? ` · AEC ${providerStatus.diagnostics.audio.echoCancellation ? "on" : "off"}`
                  : ""}
                {providerStatus.diagnostics.audio.headset ? " · headset" : ""}
              </div>
              {providerStatus.diagnostics.providers.map((provider) => (
                <div className="provider-diagnostic-row" key={`${provider.kind}:${provider.providerId}`}>
                  <span>{provider.kind.toUpperCase()} · {provider.providerId}</span>
                  <span>
                    {provider.locality} · {provider.warm ? "warm" : "cold"} · {provider.healthState || provider.runtimeState} · circuit {provider.circuitState}
                    {provider.lastLatencyMs !== undefined ? ` · ${Math.round(provider.lastLatencyMs)} ms` : ""}
                    {provider.errorRate ? ` · ${Math.round(provider.errorRate * 100)}% errors` : ""}
                  </span>
                </div>
              ))}
              {providerStatus.diagnostics.activeSelections.map((selection) => (
                <div className="card-hint" key={`selection:${selection.kind}`}>
                  Selected {selection.kind.toUpperCase()}: {selection.providerId} ({selection.locality})
                  {selection.fallbackReason ? ` · fallback: ${selection.fallbackReason}` : ""}
                </div>
              ))}
              {providerStatus.diagnostics.lastTurn && (
                <div className="card-hint provider-waterfall">
                  Last turn {providerStatus.diagnostics.lastTurn.state || "unknown"}: {providerStatus.diagnostics.lastTurn.spans
                    .slice(-8)
                    .map((span) => `${span.stage} ${Math.round(span.elapsedMs)}ms`)
                    .join(" → ") || "no timing spans yet"}
                </div>
              )}
              {providerStatus.diagnostics.rollout && (
                <div className="card-hint">
                  Rollout cohort {providerStatus.diagnostics.rollout.cohort} · disabled gates: {providerStatus.diagnostics.rollout.disabledFlags.join(", ") || "none"}
                  {providerStatus.diagnostics.rollout.lastRollbackReason
                    ? ` · last rollback: ${providerStatus.diagnostics.rollout.lastRollbackReason}`
                    : ""}
                </div>
              )}
              <button
                className="btn-secondary"
                onClick={async () => {
                  await window.foxy.voiceDiagnosticsMode(
                    !providerStatus.diagnostics.diagnosticMode.active,
                  );
                  await loadProviderStatus();
                }}
              >
                {providerStatus.diagnostics.diagnosticMode.active
                  ? "Stop diagnostic mode"
                  : "Enable diagnostics for 10 minutes"}
              </button>
              <div className="card-hint">
                Diagnostics retain timing, state, usage, and device metadata only—never audio, transcripts, prompts, tool results, or API keys.
              </div>
            </div>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={providerStatus.featureFlags.cloudTts}
                disabled={providerBusy === "cloud-tts-flag"}
                onChange={async (e) => {
                  const enabled = e.target.checked;
                  setProviderBusy("cloud-tts-flag");
                  const result: ProviderIpcResult<{
                    cloudTts: boolean;
                    unifiedSpeaker: boolean;
                  }> = await window.foxy.voiceCloudTtsSetEnabled(enabled);
                  setProviderBusy(null);
                  await loadProviderStatus();
                  setProviderMessage(
                    result.ok
                      ? enabled
                        ? "Cloud TTS preview enabled; unified streaming speaker is enabled too."
                        : "Cloud TTS preview disabled; active cloud speech was cancelled."
                      : result.error || "Cloud TTS preview update failed.",
                  );
                }}
              />
              Enable cloud TTS preview runtime
            </label>
            <label className="setting-row">
              Speech recognition
              <select
                value={providerStatus.settings.sttPreference}
                disabled={providerBusy === "settings"}
                onChange={(e) =>
                  setProviderField(
                    "sttPreference",
                    e.target.value as ProviderPreference,
                  )
                }
              >
                <option value="local">Local</option>
                <option value="cloud">Cloud</option>
                <option value="auto">Automatic</option>
              </select>
            </label>
            <label className="setting-row">
              Speech synthesis
              <select
                value={providerStatus.settings.ttsPreference}
                disabled={providerBusy === "settings"}
                onChange={(e) =>
                  setProviderField(
                    "ttsPreference",
                    e.target.value as ProviderPreference,
                  )
                }
              >
                <option value="local">Local</option>
                <option value="cloud">Cloud</option>
                <option value="auto">Automatic</option>
              </select>
            </label>
            <label className="setting-row">
              Cloud STT profile
              <select
                value={providerStatus.settings.cloudSttProfileId || ""}
                onChange={(e) =>
                  setProviderField(
                    "cloudSttProfileId",
                    e.target.value || undefined,
                  )
                }
              >
                <option value="">None</option>
                {providerStatus.profiles
                  .filter((profile) => profile.kinds.includes("stt"))
                  .map((profile) => (
                    <option key={profile.profileId} value={profile.profileId}>
                      {profile.label}
                    </option>
                  ))}
              </select>
            </label>
            <label className="setting-row">
              Cloud TTS profile
              <select
                value={providerStatus.settings.cloudTtsProfileId || ""}
                onChange={(e) =>
                  setProviderField(
                    "cloudTtsProfileId",
                    e.target.value || undefined,
                  )
                }
              >
                <option value="">None</option>
                {providerStatus.profiles
                  .filter((profile) => profile.kinds.includes("tts"))
                  .map((profile) => (
                    <option key={profile.profileId} value={profile.profileId}>
                      {profile.label}
                    </option>
                  ))}
              </select>
            </label>
            {selectedCloudTtsCapability?.voices?.length ? (
              <label className="setting-row">
                Cloud TTS voice
                <select
                  value={
                    providerStatus.settings.preferredVoiceByProvider[
                      selectedCloudTtsCapability.id
                    ] ||
                    (selectedCloudTtsCapability.id === "gemini-streaming-tts"
                      ? "Kore"
                      : "coral")
                  }
                  onChange={(e) =>
                    setProviderField("preferredVoiceByProvider", {
                      ...providerStatus.settings.preferredVoiceByProvider,
                      [selectedCloudTtsCapability.id]: e.target.value,
                    })
                  }
                >
                  {selectedCloudTtsCapability.voices.map((voice) => (
                    <option key={voice.id} value={voice.id}>
                      {voice.id}
                      {voice.styles?.[0] ? ` — ${voice.styles[0]}` : ""}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="setting-row">
              <input
                type="checkbox"
                checked={providerStatus.settings.allowCloudMicrophoneAudio}
                onChange={(e) =>
                  setProviderField("allowCloudMicrophoneAudio", e.target.checked)
                }
              />
              Allow microphone speech to the selected cloud STT provider
            </label>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={providerStatus.settings.allowCloudAssistantText}
                onChange={(e) =>
                  setProviderField("allowCloudAssistantText", e.target.checked)
                }
              />
              Allow speakable assistant text to the selected cloud TTS provider
              for AI-generated voice output
            </label>
            <label className="setting-row">
              Language
              <input
                className="text-input"
                value={providerStatus.settings.preferredLanguage}
                onChange={(e) =>
                  setProviderStatus({
                    ...providerStatus,
                    settings: {
                      ...providerStatus.settings,
                      preferredLanguage: e.target.value,
                    },
                  })
                }
                onBlur={() => void saveProviderSettings(providerStatus.settings)}
              />
            </label>
            <div className="card-hint">
              Local/local remains the default. Automatic selection never bypasses
              either cloud consent. Cloud fallback is disabled by default.
            </div>
            <button
              className="btn-secondary"
              disabled={providerBusy === "settings"}
              onClick={async () => {
                setProviderBusy("settings");
                const result: ProviderIpcResult<VoiceProviderSettingsView> =
                  await window.foxy.voiceProviderResetSettings();
                setProviderBusy(null);
                await loadProviderStatus();
                setProviderMessage(
                  result.ok
                    ? "Voice providers reset to local/local; cloud consent is off."
                    : result.error || "Reset failed",
                );
              }}
            >
              Reset provider policy
            </button>
          </>
        )}
      </div>

      <div className="card">
        <div className="card-title">Conversation brain</div>
        {!llmStatus ? (
          <div className="card-hint">Loading conversation providers…</div>
        ) : (
          <>
            <div className="provider-status">
              <strong>{llmStatus.active.providerId === "nvidia" ? "NVIDIA Build / NIM" : "Claude CLI"}</strong>
              <span>{llmStatus.active.model}</span>
              <span className={`conn-pill ${llmStatus.active.degraded ? "off" : "ok"}`}>
                {llmStatus.active.degraded ? "fallback active" : "active"}
              </span>
            </div>
            <label className="setting-row">
              Provider
              <select
                value={llmStatus.settings.preference}
                disabled={providerBusy === "llm-settings"}
                onChange={(e) => setLlmField(
                  "preference", e.target.value as "claude-cli" | "nvidia",
                )}
              >
                <option value="claude-cli">Claude CLI (local headless)</option>
                <option value="nvidia">NVIDIA Build API</option>
              </select>
            </label>
            <label className="setting-row">
              NVIDIA profile
              <select
                value={llmStatus.settings.nvidiaProfileId || ""}
                onChange={(e) => setLlmField("nvidiaProfileId", e.target.value || undefined)}
              >
                <option value="">None</option>
                {llmStatus.profiles.map((profile) => (
                  <option key={profile.profileId} value={profile.profileId}>
                    {profile.label} · {profile.validationStatus}
                  </option>
                ))}
              </select>
            </label>
            <label className="setting-row">
              Default NVIDIA model
              <select
                value={llmStatus.settings.defaultNvidiaModel}
                onChange={(e) => setLlmField("defaultNvidiaModel", e.target.value)}
              >
                {llmStatus.models
                  .filter((model) => llmStatus.settings.allowNonCommercialModels || model.licenseUse === "commercial-ok")
                  .map((model) => (
                    <option key={model.id} value={model.id}>{model.label}</option>
                  ))}
              </select>
            </label>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={llmStatus.settings.allowCloudPromptData}
                onChange={(e) => setLlmField("allowCloudPromptData", e.target.checked)}
              />
              Allow conversation prompts and recent context to NVIDIA
            </label>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={llmStatus.settings.autoModelRouting}
                onChange={(e) => setLlmField("autoModelRouting", e.target.checked)}
              />
              Route by task capability and latency
            </label>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={llmStatus.settings.allowAutomaticClaudeFallback}
                onChange={(e) => setLlmField("allowAutomaticClaudeFallback", e.target.checked)}
              />
              Fall back to Claude when NVIDIA fails
            </label>
            <label className="setting-row">
              <input
                type="checkbox"
                checked={llmStatus.settings.allowNonCommercialModels}
                onChange={(e) => setLlmField("allowNonCommercialModels", e.target.checked)}
              />
              Show non-commercial/evaluation models (MiniMax M3)
            </label>
            <div className="card-hint">
              Tool and connector actions remain on Claude’s permission-controlled lane. NVIDIA reasoning
              is never spoken. Provider logs contain only route, model, timing, outcome, and token counts.
            </div>
            {llmStatus.settings.autoModelRouting && (
              <div className="provider-diagnostics">
                {llmStatus.models.map((model) => (
                  <div className="provider-diagnostic-row" key={model.id}>
                    <span>{model.label}</span>
                    <span>{model.strengths.join(" · ")} · {model.latencyClass}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <div className="card">
        <div className="card-title">Encrypted cloud profiles</div>
        <div className="card-hint">
          Secrets use Windows OS encryption and are never readable from this UI.
          {providerStatus && !providerStatus.encryptionAvailable
            ? " OS encryption is currently unavailable, so profile writes are disabled."
            : ""}
        </div>
        <button
          className="btn-secondary"
          disabled={!providerStatus?.encryptionAvailable}
          onClick={() => {
            setProfileProviderId("google-gemini");
            setProfileLabel("Google Gemini TTS");
            setProfileKinds(["tts"]);
            setProfileEndpoint("");
            setProfileRegion("");
            setProviderMessage(
              "Gemini preset ready. Paste the API key, create the encrypted profile, then Test it.",
            );
          }}
        >
          Set up Google Gemini TTS
        </button>
        <button
          className="btn-secondary"
          disabled={!providerStatus?.encryptionAvailable}
          onClick={() => {
            setProfileProviderId("nvidia");
            setProfileLabel("NVIDIA Build LLM");
            setProfileKinds(["llm"]);
            setProfileEndpoint("https://integrate.api.nvidia.com/v1");
            setProfileRegion("");
            setProviderMessage(
              "NVIDIA preset ready. Paste the API key, create the encrypted profile, then Test it.",
            );
          }}
        >
          Set up NVIDIA Build LLM
        </button>
        {providerStatus?.profiles.map((profile) => (
          <div className="provider-profile" key={profile.profileId}>
            <div>
              <strong>{profile.label}</strong>
              <div className="card-hint">
                {profile.providerId} · {profile.kinds.join(" + ").toUpperCase()} · {profile.validationStatus}
                {profile.region ? ` · ${profile.region}` : ""}
              </div>
            </div>
            <div className="provider-profile-actions">
              <button
                className="btn-secondary"
                disabled={providerBusy === `test:${profile.profileId}`}
                onClick={() => void testProfile(profile.profileId)}
              >
                Test
              </button>
              <button
                className="btn-secondary"
                disabled={providerBusy === `delete:${profile.profileId}`}
                onClick={() => void deleteProfile(profile.profileId)}
              >
                Delete
              </button>
            </div>
          </div>
        ))}
        <div className="provider-profile-form">
          <input
            className="text-input"
            value={profileProviderId}
            placeholder="Provider ID"
            onChange={(e) => setProfileProviderId(e.target.value)}
            list="voice-provider-identifiers"
          />
          <datalist id="voice-provider-identifiers">
            <option value="google-gemini">Google Gemini</option>
            <option value="openai">OpenAI</option>
            <option value="nvidia">NVIDIA Build / NIM</option>
          </datalist>
          <input
            className="text-input"
            value={profileLabel}
            placeholder="Profile label"
            onChange={(e) => setProfileLabel(e.target.value)}
          />
          <input
            className="text-input"
            type="password"
            autoComplete="off"
            value={profileCredential}
            placeholder="API key or credential"
            onChange={(e) => setProfileCredential(e.target.value)}
          />
          <input
            className="text-input"
            value={profileEndpoint}
            placeholder="HTTPS endpoint (optional)"
            onChange={(e) => setProfileEndpoint(e.target.value)}
          />
          <input
            className="text-input"
            value={profileRegion}
            placeholder="Region (optional)"
            onChange={(e) => setProfileRegion(e.target.value)}
          />
          <div className="setting-row">
            {(["stt", "tts", "llm"] as const).map((kind) => (
              <label key={kind}>
                <input
                  type="checkbox"
                  checked={profileKinds.includes(kind)}
                  onChange={(e) =>
                    setProfileKinds((current) =>
                      e.target.checked
                        ? [...new Set([...current, kind])]
                        : current.filter((item) => item !== kind),
                    )
                  }
                />
                {kind.toUpperCase()}
              </label>
            ))}
          </div>
          <button
            className="btn-apply"
            disabled={
              providerBusy === "create" ||
              !providerStatus?.encryptionAvailable ||
              !profileProviderId ||
              !profileLabel ||
              !profileCredential ||
              profileKinds.length === 0
            }
            onClick={() => void createProfile()}
          >
            Create encrypted profile
          </button>
        </div>
        {providerStatus && providerStatus.profiles.length > 0 && (
          <div className="provider-profile-form">
            <select
              value={rotateProfileId}
              onChange={(e) => setRotateProfileId(e.target.value)}
            >
              <option value="">Select profile to rotate</option>
              {providerStatus.profiles.map((profile) => (
                <option key={profile.profileId} value={profile.profileId}>
                  {profile.label}
                </option>
              ))}
            </select>
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              value={rotatedCredential}
              placeholder="Replacement credential"
              onChange={(e) => setRotatedCredential(e.target.value)}
            />
            <button
              className="btn-secondary"
              disabled={
                providerBusy === "rotate" ||
                !rotateProfileId ||
                !rotatedCredential
              }
              onClick={() => void rotateCredential()}
            >
              Rotate credential
            </button>
          </div>
        )}
        {providerMessage && <div className="card-hint provider-message">{providerMessage}</div>}
      </div>

      <div className="card">
        <div className="card-title">Connected data sources</div>
        <div className="card-hint">
          Foxy reads from these through your Claude CLI connection. Any write
          (send, create, update) is spoken back for your confirmation first.
        </div>
        <div className="conn-account-row">
          <span className="conn-account">Slack</span>
          <span className="conn-pill ok">via Claude CLI</span>
        </div>
        <div className="conn-account-row">
          <span className="conn-account">Notion</span>
          <span className="conn-pill ok">via Claude CLI</span>
        </div>
        <div className="conn-account-row">
          <span className="conn-account">Azure DevOps</span>
          <span className="conn-pill ok">via Claude CLI</span>
        </div>
      </div>
    </div>
  );
}

type Tab = "connectors" | "voice" | "testing" | "activity";
const TABS: { id: Tab; label: string }[] = [
  { id: "connectors", label: "Connectors" },
  { id: "voice", label: "Voice" },
  { id: "testing", label: "Testing" },
  { id: "activity", label: "Activity" },
];

function App() {
  const [tab, setTab] = useState<Tab>("connectors");
  return (
    <div className="app">
      <header className="app-header">
        <span className="header-title">Foxy</span>
      </header>
      <nav className="tab-bar">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab-btn${tab === t.id ? " active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>
      <main className="tab-body">
        {tab === "connectors" ? (
          <ConnectorsTab />
        ) : tab === "voice" ? (
          <VoiceTab />
        ) : tab === "testing" ? (
          <TestingTab />
        ) : (
          <ActivityTab />
        )}
      </main>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
