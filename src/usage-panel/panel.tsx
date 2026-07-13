import { useState, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "./panel.css";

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

function VoiceTab() {
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [ttsVoice, setTtsVoice] = useState("af_bella");
  const [ttsSpeed, setTtsSpeed] = useState(1.1);
  const [wakeEnabled, setWakeEnabled] = useState(false);
  const [greetEnabled, setGreetEnabled] = useState(true);
  const [autoStart, setAutoStart] = useState(false);

  useEffect(() => {
    window.foxy?.getSettings().then((s: any) => {
      setVoiceEnabled(s?.voiceEnabled ?? false);
      setTtsVoice(s?.voiceTtsVoice ?? "af_bella");
      setTtsSpeed(s?.voiceTtsSpeed ?? 1.1);
      setWakeEnabled(s?.voiceWakeEnabled ?? false);
      setGreetEnabled(s?.greetingEnabled ?? true);
    });
    window.foxy
      ?.autostartGet?.()
      .then((r: { enabled: boolean }) => setAutoStart(!!r?.enabled));
  }, []);

  const toggleVoice = (next: boolean) => {
    setVoiceEnabled(next);
    window.foxy.voiceSetEnabled(next);
  };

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
          Enable voice (push-to-talk)
        </label>
        <div className="card-hint">
          When on, press <strong>Ctrl+Shift+V</strong> to talk to Foxy. Replies
          are spoken. First use loads the speech model once.
        </div>
      </div>

      <div className="card">
        <div className="card-title">Hands-free & presence</div>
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
          Wake word — “Hey Foxy” (always listening)
        </label>
        <div className="card-hint">
          Keeps the mic open and starts a turn when you say “Hey Foxy”. A mic
          badge shows on the mascot while armed. Recording auto-stops when you
          finish speaking — no second press.
        </div>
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
