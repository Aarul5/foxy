import { useState, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "./panel.css";

declare global {
  interface Window {
    foxy: any;
  }
}

// ─── Types (mirrored from main/usage/types.ts — no shared import across renderer boundary) ──

interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUSD: number;
}

interface ProjectBreakdown extends TokenCounts {
  projectKey: string;
  projectName: string;
}

interface ModelBreakdown extends TokenCounts {
  model: string;
  displayName: string;
}

interface ToolBreakdown {
  toolName: string;
  callCount: number;
}

interface TimelinePoint extends TokenCounts {
  date: string;
}

interface AggregatedBreakdown {
  projects: ProjectBreakdown[];
  models: ModelBreakdown[];
  tools: ToolBreakdown[];
  cacheEffectiveness: number;
  timeline: TimelinePoint[];
  totals: TokenCounts;
}

interface UsageState {
  currentBlock: {
    id: string;
    startTime: number;
    endTime: number;
    totalTokens: number;
    costUSD: number;
  } | null;
  currentPercent: number; // cost-based: block.costUSD / baselineCostUSD * 100
  blockResetAt: number | null;
  baselineCostUSD: number; // USD cost = 100%
  burnRate: { tokensPerMinute: number; costPerHour: number } | null;
  projection: {
    projectedTotalTokens: number;
    projectedTotalCost: number;
  } | null;
  etaTo90: number | null;
  breakdown: AggregatedBreakdown;
  usageLimitResetTime: number | null;
  lastRefreshed: number;
  worryMode: boolean;
  activeModel: string | null;
  showUsage: boolean;
}

interface UsageSettings {
  pollingEnabled: boolean;
  pollingIntervalActive: number;
  pollingIntervalIdle: number;
  baselineMode: "auto" | number;
  quietHours: { enabled: boolean; from: string; to: string } | null;
  showModelInfo: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtCost(usd: number): string {
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

function fmtCountdown(targetMs: number): string {
  const diff = targetMs - Date.now();
  if (diff <= 0) return "now";
  const totalMins = Math.ceil(diff / 60_000);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ─── LED Bar ──────────────────────────────────────────────────────────────────

function LedBar({ percent, height = 6 }: { percent: number; height?: number }) {
  const clamped = Math.min(100, percent);
  const color =
    clamped >= 90
      ? "#ef4444"
      : clamped >= 75
        ? "#f97316"
        : clamped >= 50
          ? "#facc15"
          : "#22c55e";
  return (
    <div className="led-bar-track" style={{ height }}>
      <div
        className="led-bar-fill"
        style={{ width: `${clamped}%`, background: color }}
      />
    </div>
  );
}

// ─── Tabs ─────────────────────────────────────────────────────────────────────

type Tab =
  | "overview"
  | "projects"
  | "models"
  | "cache"
  | "tools"
  | "timeline"
  | "connectors"
  | "settings";
const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "projects", label: "Projects" },
  { id: "models", label: "Models" },
  { id: "cache", label: "Cache" },
  { id: "tools", label: "Tools" },
  { id: "timeline", label: "Timeline" },
  { id: "connectors", label: "Connectors" },
  { id: "settings", label: "Settings" },
];

// ─── Overview tab ─────────────────────────────────────────────────────────────

function OverviewTab({ state }: { state: UsageState }) {
  const {
    currentPercent,
    blockResetAt,
    baselineCostUSD,
    burnRate,
    projection,
    etaTo90,
    usageLimitResetTime,
    breakdown,
  } = state;

  const blockCost = state.currentBlock?.costUSD ?? 0;
  const pctColor =
    currentPercent >= 90
      ? "#ef4444"
      : currentPercent >= 75
        ? "#f97316"
        : "#facc15";

  return (
    <div className="tab-content">
      {/* Limit reached banner */}
      {usageLimitResetTime && usageLimitResetTime > Date.now() && (
        <div className="banner banner-error">
          🔴 Usage limit reached — resets in {fmtCountdown(usageLimitResetTime)}{" "}
          ({fmtTime(usageLimitResetTime)})
        </div>
      )}

      {/* Block gauge — cost-based */}
      <div className="card">
        <div className="card-header">
          <span className="card-title">5-hour block</span>
          <span className="card-subtitle">
            {blockResetAt
              ? `resets in ${fmtCountdown(blockResetAt)}`
              : "no active block"}
          </span>
        </div>
        <LedBar percent={currentPercent} height={8} />
        <div className="gauge-labels">
          <span className="pct-label" style={{ color: pctColor }}>
            {currentPercent.toFixed(1)}%
          </span>
          <span className="dim">
            {fmtCost(blockCost)}
            {baselineCostUSD > 0 && <> of {fmtCost(baselineCostUSD)} budget</>}
          </span>
        </div>
        <div className="cost-note">
          {fmt(state.currentBlock?.totalTokens ?? 0)} tokens total
          {baselineCostUSD === 0 && (
            <span className="warn-note">
              {" "}
              · Set a baseline in Settings for accurate %
            </span>
          )}
        </div>
      </div>

      {/* Burn rate + projection */}
      {burnRate && (
        <div className="card">
          <div className="card-title">Burn rate</div>
          <div className="stat-row">
            <StatItem
              label="Cost / hour"
              value={fmtCost(burnRate.costPerHour)}
            />
            <StatItem
              label="Tokens / min"
              value={fmt(Math.round(burnRate.tokensPerMinute))}
            />
            {projection && (
              <StatItem
                label="Projected cost"
                value={fmtCost(projection.projectedTotalCost)}
              />
            )}
          </div>
          {etaTo90 && etaTo90 > Date.now() && (
            <div className="eta-row">⏱ 90% in ~{fmtCountdown(etaTo90)}</div>
          )}
        </div>
      )}

      {/* 14-day totals */}
      <div className="card">
        <div className="card-title">Last 14 days</div>
        <div className="stat-row">
          <StatItem
            label="Total cost"
            value={fmtCost(breakdown.totals.costUSD)}
          />
          <StatItem label="Input" value={fmt(breakdown.totals.inputTokens)} />
          <StatItem label="Output" value={fmt(breakdown.totals.outputTokens)} />
          <StatItem
            label="Cached"
            value={fmt(breakdown.totals.cacheReadTokens)}
          />
        </div>
      </div>
    </div>
  );
}

function StatItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat-item">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}

// ─── Projects tab ─────────────────────────────────────────────────────────────

function ProjectsTab({ projects }: { projects: ProjectBreakdown[] }) {
  if (projects.length === 0)
    return <EmptyState message="No project data yet" />;
  const max = projects[0]?.totalTokens ?? 1;
  return (
    <div className="tab-content">
      {projects.map((p) => (
        <div key={p.projectKey} className="row-item">
          <div className="row-header">
            <span className="row-name" title={p.projectKey}>
              {p.projectName}
            </span>
            <span className="row-meta">
              {fmt(p.totalTokens)} · {fmtCost(p.costUSD)}
            </span>
          </div>
          <LedBar percent={(p.totalTokens / max) * 100} height={4} />
        </div>
      ))}
    </div>
  );
}

// ─── Models tab ───────────────────────────────────────────────────────────────

function ModelsTab({ models }: { models: ModelBreakdown[] }) {
  if (models.length === 0) return <EmptyState message="No model data yet" />;
  const max = models[0]?.totalTokens ?? 1;
  return (
    <div className="tab-content">
      {models.map((m) => (
        <div key={m.model} className="row-item">
          <div className="row-header">
            <span className="row-name">{m.displayName}</span>
            <span className="row-meta">
              {fmt(m.totalTokens)} · {fmtCost(m.costUSD)}
            </span>
          </div>
          <LedBar percent={(m.totalTokens / max) * 100} height={4} />
          <div className="token-split">
            <span>↑ {fmt(m.inputTokens)} in</span>
            <span>↓ {fmt(m.outputTokens)} out</span>
            <span>📦 {fmt(m.cacheReadTokens)} cached</span>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Cache tab ────────────────────────────────────────────────────────────────

function CacheTab({ breakdown }: { breakdown: AggregatedBreakdown }) {
  const eff = breakdown.cacheEffectiveness;
  const { cacheReadTokens, cacheCreationTokens, inputTokens, totalTokens } =
    breakdown.totals;
  const savedTokens = cacheReadTokens; // reads avoided re-sending
  const effPct = (eff * 100).toFixed(1);

  return (
    <div className="tab-content">
      <div className="card">
        <div className="card-header">
          <span className="card-title">Cache effectiveness</span>
          <span className="card-subtitle">{effPct}%</span>
        </div>
        <LedBar percent={eff * 100} height={8} />
        <div className="dim" style={{ marginTop: 6, fontSize: 11 }}>
          {effPct}% of input tokens served from cache
        </div>
      </div>
      <div className="card">
        <div className="card-title">Cache stats (14 days)</div>
        <div className="stat-row">
          <StatItem label="Cache reads" value={fmt(cacheReadTokens)} />
          <StatItem label="Cache writes" value={fmt(cacheCreationTokens)} />
          <StatItem label="Direct input" value={fmt(inputTokens)} />
          <StatItem label="Tokens saved" value={fmt(savedTokens)} />
        </div>
      </div>
    </div>
  );
}

// ─── Tools tab ────────────────────────────────────────────────────────────────

function ToolsTab({ tools }: { tools: ToolBreakdown[] }) {
  if (tools.length === 0)
    return (
      <EmptyState message="No tool data yet — tool calls are tracked from new sessions" />
    );
  const max = tools[0]?.callCount ?? 1;
  return (
    <div className="tab-content">
      {tools.map((t) => (
        <div key={t.toolName} className="row-item">
          <div className="row-header">
            <span className="row-name mono">{t.toolName}</span>
            <span className="row-meta">{t.callCount} calls</span>
          </div>
          <LedBar percent={(t.callCount / max) * 100} height={4} />
        </div>
      ))}
    </div>
  );
}

// ─── Timeline tab ─────────────────────────────────────────────────────────────

function TimelineTab({ timeline }: { timeline: TimelinePoint[] }) {
  if (timeline.length === 0)
    return <EmptyState message="No timeline data yet" />;
  const maxTokens = Math.max(...timeline.map((t) => t.totalTokens), 1);
  return (
    <div className="tab-content">
      <div className="card">
        <div className="card-title">Daily token usage (last 14 days)</div>
        <div className="sparkline">
          {timeline.map((point) => {
            const pct = (point.totalTokens / maxTokens) * 100;
            return (
              <div
                key={point.date}
                className="spark-col"
                title={`${point.date}: ${fmt(point.totalTokens)} tokens · ${fmtCost(point.costUSD)}`}
              >
                <div
                  className="spark-bar"
                  style={{ height: `${Math.max(4, pct)}%` }}
                />
                <div className="spark-date">{point.date.slice(5)}</div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="card">
        <div className="card-title">Daily breakdown</div>
        {[...timeline].reverse().map((point) => (
          <div key={point.date} className="day-row">
            <span className="day-date">{point.date}</span>
            <span className="day-tokens">{fmt(point.totalTokens)}</span>
            <span className="day-cost dim">{fmtCost(point.costUSD)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── Settings tab ─────────────────────────────────────────────────────────────

function SettingsTab({
  persistedShowUsage = true,
  settings,
}: {
  persistedShowUsage?: boolean;
  settings?: UsageSettings | null;
}) {
  const [showUsage, setShowUsage] = useState(persistedShowUsage);
  const [showModelInfo, setShowModelInfo] = useState(
    settings?.showModelInfo ?? true,
  );

  // Sync checkbox when the persisted value changes (e.g. toggled via tray menu
  // while the panel is open, or on initial state load).
  useEffect(() => {
    setShowUsage(persistedShowUsage);
  }, [persistedShowUsage]);

  const [pollingEnabled, setPollingEnabled] = useState(
    settings?.pollingEnabled ?? true,
  );
  const [activeInterval, setActiveInterval] = useState(
    settings?.pollingIntervalActive ?? 30,
  );
  const [idleInterval, setIdleInterval] = useState(
    settings?.pollingIntervalIdle ?? 120,
  );
  const [baselineMode, setBaselineMode] = useState<"auto" | number>(
    settings?.baselineMode ?? "auto",
  );
  const [quietEnabled, setQuietEnabled] = useState(
    settings?.quietHours?.enabled ?? false,
  );
  const [quietFrom, setQuietFrom] = useState(
    settings?.quietHours?.from ?? "22:00",
  );
  const [quietTo, setQuietTo] = useState(settings?.quietHours?.to ?? "09:00");

  // Sync form when settings first arrive from async IPC fetch
  useEffect(() => {
    if (!settings) return;
    setShowModelInfo(settings.showModelInfo ?? true);
    setPollingEnabled(settings.pollingEnabled);
    setActiveInterval(settings.pollingIntervalActive);
    setIdleInterval(settings.pollingIntervalIdle);
    setBaselineMode(settings.baselineMode);
    setQuietEnabled(settings.quietHours?.enabled ?? false);
    setQuietFrom(settings.quietHours?.from ?? "22:00");
    setQuietTo(settings.quietHours?.to ?? "09:00");
  }, [settings]);

  const applyPolling = () => {
    window.foxy.setUsagePolling(pollingEnabled, activeInterval, idleInterval);
  };

  const applyBaseline = () => {
    window.foxy.setUsageBaseline(baselineMode);
  };

  const applyQuietHours = () => {
    window.foxy.setUsageQuietHours(quietEnabled, quietFrom, quietTo);
  };

  return (
    <div className="tab-content settings-tab">
      <div className="card">
        <div className="card-title">Display</div>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={showUsage}
            onChange={(e) => {
              setShowUsage(e.target.checked);
              window.foxy.setUsageShow(e.target.checked);
            }}
          />
          Show usage meter in overlay
        </label>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={showModelInfo}
            onChange={(e) => {
              setShowModelInfo(e.target.checked);
              window.foxy.setUsageShowModel(e.target.checked);
            }}
          />
          Show model name in overlay
        </label>
      </div>

      <div className="card">
        <div className="card-title">Polling</div>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={pollingEnabled}
            onChange={(e) => setPollingEnabled(e.target.checked)}
          />
          Enable live polling
        </label>
        <div className="setting-row">
          <label>Active interval (s)</label>
          <input
            type="number"
            className="num-input"
            value={activeInterval}
            min={10}
            max={300}
            onChange={(e) => setActiveInterval(Number(e.target.value))}
          />
        </div>
        <div className="setting-row">
          <label>Idle interval (s)</label>
          <input
            type="number"
            className="num-input"
            value={idleInterval}
            min={30}
            max={600}
            onChange={(e) => setIdleInterval(Number(e.target.value))}
          />
        </div>
        <button className="btn-apply" onClick={applyPolling}>
          Apply
        </button>
      </div>

      <div className="card">
        <div className="card-title">5-hour budget baseline (= 100%)</div>
        <div className="card-hint">
          Sets the cost target for your 5-hour block. "Auto" learns from your
          usage history. Pick a fixed amount if you know your plan limit.
        </div>
        <div className="setting-row">
          <select
            className="sel-input"
            value={String(baselineMode)}
            onChange={(e) =>
              setBaselineMode(
                e.target.value === "auto" ? "auto" : Number(e.target.value),
              )
            }
          >
            <option value="auto">Auto (calibrates from usage history)</option>
            <option value="2">$2 / block (light use)</option>
            <option value="5">$5 / block (moderate)</option>
            <option value="10">$10 / block (heavy)</option>
            <option value="20">$20 / block (Claude Max)</option>
            <option value="25">$25 / block</option>
            <option value="30">$30 / block</option>
            <option value="35">$35 / block</option>
            <option value="40">$40 / block</option>
            <option value="45">$45 / block</option>
            <option value="50">$50 / block</option>
          </select>
        </div>
        <button className="btn-apply" onClick={applyBaseline}>
          Apply
        </button>
      </div>

      <div className="card">
        <div className="card-title">Quiet hours (no notifications)</div>
        <label className="setting-row">
          <input
            type="checkbox"
            checked={quietEnabled}
            onChange={(e) => setQuietEnabled(e.target.checked)}
          />
          Enable quiet hours
        </label>
        <div className="setting-row">
          <label>From</label>
          <input
            type="time"
            className="time-input"
            value={quietFrom}
            onChange={(e) => setQuietFrom(e.target.value)}
          />
          <label>To</label>
          <input
            type="time"
            className="time-input"
            value={quietTo}
            onChange={(e) => setQuietTo(e.target.value)}
          />
        </div>
        <button className="btn-apply" onClick={applyQuietHours}>
          Apply
        </button>
      </div>

      <div className="card">
        <div className="card-title">Alerts</div>
        <button
          className="btn-secondary"
          onClick={() => window.foxy.snoozeUsage()}
        >
          Snooze alerts 1 hour
        </button>
        <button
          className="btn-secondary"
          style={{ marginLeft: 8 }}
          onClick={() => window.foxy.clearUsageSnooze()}
        >
          Clear snooze
        </button>
      </div>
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
    </div>
  );
}

// ─── Shared ───────────────────────────────────────────────────────────────────

function EmptyState({ message }: { message: string }) {
  return <div className="empty-state">{message}</div>;
}

// ─── App ──────────────────────────────────────────────────────────────────────

function App() {
  const [state, setState] = useState<UsageState | null>(null);
  const [settings, setSettings] = useState<UsageSettings | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("overview");
  const [lastRefreshed, setLastRefreshed] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    const s = await window.foxy.refreshUsage();
    if (s) {
      setState(s);
      setLastRefreshed(Date.now());
    }
  }, []);

  useEffect(() => {
    if (!window.foxy) return;

    window.foxy.getUsageState().then((s: UsageState | null) => {
      if (s) {
        setState(s);
        setLastRefreshed(s.lastRefreshed);
      }
    });

    window.foxy.getUsageSettings().then((s: UsageSettings | null) => {
      if (s) setSettings(s);
    });

    const unsub = window.foxy.onUsageStateUpdated((s: UsageState) => {
      setState(s);
      setLastRefreshed(s.lastRefreshed);
    });

    return unsub;
  }, []);

  return (
    <div className="app">
      <header className="app-header">
        <div className="header-left">
          <span className="header-title">Usage</span>
          {state?.blockResetAt && (
            <span className="header-subtitle">
              block resets in {fmtCountdown(state.blockResetAt)}
            </span>
          )}
        </div>
        <button className="btn-refresh" onClick={refresh} title="Refresh now">
          ↻
        </button>
      </header>

      <nav className="tab-bar">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab-btn${activeTab === t.id ? " active" : ""}`}
            onClick={() => setActiveTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <main className="tab-body">
        {!state ? (
          <EmptyState message="Loading usage data…" />
        ) : activeTab === "overview" ? (
          <OverviewTab state={state} />
        ) : activeTab === "projects" ? (
          <ProjectsTab projects={state.breakdown.projects} />
        ) : activeTab === "models" ? (
          <ModelsTab models={state.breakdown.models} />
        ) : activeTab === "cache" ? (
          <CacheTab breakdown={state.breakdown} />
        ) : activeTab === "tools" ? (
          <ToolsTab tools={state.breakdown.tools} />
        ) : activeTab === "timeline" ? (
          <TimelineTab timeline={state.breakdown.timeline} />
        ) : activeTab === "connectors" ? (
          <ConnectorsTab />
        ) : (
          <SettingsTab
            persistedShowUsage={state?.showUsage ?? true}
            settings={settings}
          />
        )}
      </main>

      {lastRefreshed && (
        <footer className="app-footer">Updated {fmtTime(lastRefreshed)}</footer>
      )}
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
