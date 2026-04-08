import React, { useEffect, useState } from "react";
import { AppSettings } from "../../shared/types";

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

export function SettingsDialog({ isOpen, onClose }: Props) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [hookStatus, setHookStatus] = useState<any>(null);
  const [mascots, setMascots] = useState<
    Array<{ name: string; isActive: boolean }>
  >([]);
  const [importStatus, setImportStatus] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      window.notchy.getSettings().then(setSettings);
      window.notchy.getHookStatus().then(setHookStatus);
      window.notchy.listMascots().then(setMascots);
    }
  }, [isOpen]);

  if (!isOpen || !settings) return null;

  const toggle = (key: keyof AppSettings) => {
    const newValue = !settings[key];
    setSettings({ ...settings, [key]: newValue as any });
    window.notchy.setSetting(key, newValue);
  };

  const setSetting = (key: keyof AppSettings, value: any) => {
    setSettings({ ...settings, [key]: value });
    window.notchy.setSetting(key, value);
  };

  const handleInstallHooks = async () => {
    await window.notchy.installHooks();
    const status = await window.notchy.getHookStatus();
    setHookStatus(status);
    setSettings({ ...settings, hookInstalled: status.installed });
  };

  const handleUninstallHooks = async () => {
    await window.notchy.uninstallHooks();
    const status = await window.notchy.getHookStatus();
    setHookStatus(status);
    setSettings({ ...settings, hookInstalled: false });
  };

  return (
    <div className="settings-overlay" onClick={onClose}>
      <div className="settings-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <h2>Settings</h2>
          <button className="settings-close" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="settings-section">
          <h3>General</h3>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={settings.showNotch}
              onChange={() => toggle("showNotch")}
            />
            <span>Show notch overlay</span>
          </label>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={settings.soundsEnabled}
              onChange={() => toggle("soundsEnabled")}
            />
            <span>Enable sounds</span>
          </label>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={settings.notificationSoundsEnabled}
              onChange={() => toggle("notificationSoundsEnabled")}
            />
            <span>Notification sounds</span>
          </label>
        </div>

        <div className="settings-section">
          <h3>Overlay</h3>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              marginBottom: 8,
            }}
          >
            <span style={{ fontSize: 13, color: "#ccc" }}>Mascot size:</span>
            {(["S", "M", "L", "XL"] as const).map((size) => (
              <button
                key={size}
                onClick={() => setSetting("overlaySize", size)}
                style={{
                  background:
                    settings.overlaySize === size
                      ? "#6c63ff"
                      : "rgba(255,255,255,0.08)",
                  color: settings.overlaySize === size ? "#fff" : "#999",
                  border: "none",
                  borderRadius: 4,
                  padding: "3px 10px",
                  fontSize: 12,
                  cursor: "pointer",
                }}
              >
                {size}
              </button>
            ))}
          </div>
        </div>

        <div className="settings-section">
          <h3>Mascot</h3>
          <div
            style={{
              display: "flex",
              gap: 6,
              flexWrap: "wrap",
              marginBottom: 8,
            }}
          >
            {mascots.map((m) => (
              <div
                key={m.name}
                style={{ display: "flex", alignItems: "center", gap: 2 }}
              >
                <button
                  onClick={() => {
                    window.notchy.setActiveMascot(m.name);
                    setSetting("activeMascot", m.name);
                    setMascots(
                      mascots.map((x) => ({
                        ...x,
                        isActive: x.name === m.name,
                      })),
                    );
                  }}
                  style={{
                    background: m.isActive
                      ? "#6c63ff"
                      : "rgba(255,255,255,0.08)",
                    color: m.isActive ? "#fff" : "#999",
                    border: m.isActive
                      ? "1px solid #6c63ff"
                      : "1px solid rgba(255,255,255,0.1)",
                    borderRadius: "6px 0 0 6px",
                    padding: "4px 12px",
                    fontSize: 12,
                    cursor: "pointer",
                    textTransform: "capitalize",
                  }}
                >
                  {m.name}
                </button>
                {m.name !== "default" && (
                  <button
                    onClick={async () => {
                      await window.notchy.removeMascot(m.name);
                      window.notchy.listMascots().then(setMascots);
                    }}
                    style={{
                      background: "rgba(239,68,68,0.15)",
                      color: "#ef4444",
                      border: "1px solid rgba(239,68,68,0.2)",
                      borderRadius: "0 6px 6px 0",
                      padding: "4px 6px",
                      fontSize: 11,
                      cursor: "pointer",
                      lineHeight: 1,
                    }}
                    title="Remove mascot"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>

          {/* Import mascot */}
          <div style={{ marginTop: 8 }}>
            <p style={{ fontSize: 11, color: "#888", marginBottom: 6 }}>
              Import a mascot from Masko.ai (paste JSON) or a local .json file:
            </p>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                onClick={async () => {
                  const json = prompt("Paste Masko.ai JSON export here:");
                  if (!json) return;
                  setImportStatus("Importing & downloading assets...");
                  const result = await window.notchy.importMascotJson(json);
                  if (result.success) {
                    setImportStatus("Imported: " + result.name);
                    window.notchy.listMascots().then(setMascots);
                  } else {
                    setImportStatus("Error: " + result.error);
                  }
                  setTimeout(() => setImportStatus(null), 4000);
                }}
                style={{
                  background: "rgba(108,99,255,0.15)",
                  color: "#b0a8ff",
                  border: "1px solid rgba(108,99,255,0.3)",
                  borderRadius: 6,
                  padding: "5px 12px",
                  fontSize: 11,
                  cursor: "pointer",
                }}
              >
                Paste Masko JSON
              </button>
            </div>
            {importStatus && (
              <p
                style={{
                  fontSize: 11,
                  color: importStatus.startsWith("Error")
                    ? "#ef4444"
                    : "#22c55e",
                  marginTop: 6,
                }}
              >
                {importStatus}
              </p>
            )}
          </div>
        </div>

        <div className="settings-section">
          <h3>Integrations</h3>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={settings.vscodeIntegration}
              onChange={() => toggle("vscodeIntegration")}
            />
            <span>VS Code integration</span>
            <small>Auto-detect open VS Code projects</small>
          </label>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={settings.claudeIntegration}
              onChange={() => toggle("claudeIntegration")}
            />
            <span>Claude integration</span>
            <small>Auto-launch Claude CLI in project terminals</small>
          </label>
        </div>

        <div className="settings-section">
          <h3>Hook System</h3>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginBottom: 8,
            }}
          >
            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: "50%",
                background: hookStatus?.installed ? "#22c55e" : "#ef4444",
              }}
            />
            <span style={{ fontSize: 13, color: "#ccc" }}>
              {hookStatus?.installed
                ? "Hooks installed"
                : "Hooks not installed"}
            </span>
            {hookStatus?.installed ? (
              <button
                onClick={handleUninstallHooks}
                style={{
                  background: "rgba(239,68,68,0.15)",
                  color: "#ef4444",
                  border: "1px solid rgba(239,68,68,0.3)",
                  borderRadius: 4,
                  padding: "3px 10px",
                  fontSize: 11,
                  cursor: "pointer",
                  marginLeft: "auto",
                }}
              >
                Uninstall
              </button>
            ) : (
              <button
                onClick={handleInstallHooks}
                style={{
                  background: "rgba(34,197,94,0.15)",
                  color: "#22c55e",
                  border: "1px solid rgba(34,197,94,0.3)",
                  borderRadius: 4,
                  padding: "3px 10px",
                  fontSize: 11,
                  cursor: "pointer",
                  marginLeft: "auto",
                }}
              >
                Install
              </button>
            )}
          </div>
          <small style={{ color: "#666", fontSize: 11 }}>
            HTTP server port: {settings.httpPort}
          </small>
        </div>

        <div className="settings-section">
          <h3>Permission Rules</h3>
          {settings.permissionRules.length === 0 ? (
            <p style={{ color: "#666", fontSize: 12 }}>
              No auto-approve rules configured
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {settings.permissionRules.map((rule, i) => (
                <div
                  key={i}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    background: "rgba(255,255,255,0.04)",
                    borderRadius: 4,
                    padding: "4px 8px",
                  }}
                >
                  <span
                    style={{
                      fontSize: 11,
                      color: "#b0a8ff",
                      fontFamily: "monospace",
                    }}
                  >
                    {rule.toolName}
                  </span>
                  <span style={{ fontSize: 11, color: "#999", flex: 1 }}>
                    {rule.pattern}
                  </span>
                  <button
                    onClick={() => {
                      const newRules = settings.permissionRules.filter(
                        (_, j) => j !== i,
                      );
                      setSetting("permissionRules", newRules);
                    }}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "#ef4444",
                      cursor: "pointer",
                      fontSize: 12,
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="settings-section">
          <h3>About</h3>
          <p className="settings-about">
            <strong>Notchy for Windows</strong>
            <br />
            Claude Code companion with mascot overlay
            <br />
            <small>Inspired by Masko Code & adamlyttleapps/notchy</small>
          </p>
        </div>
      </div>
    </div>
  );
}
