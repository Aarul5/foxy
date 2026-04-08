import React, { useState } from "react";
import { TerminalSession } from "../../shared/types";
import { SessionTabBar } from "./SessionTabBar";
import { TerminalView } from "./TerminalView";
import { CheckpointBar } from "./CheckpointBar";
import { SettingsDialog } from "./SettingsDialog";
import { PermissionQueue } from "./PermissionQueue";
import { NotificationBell } from "./NotificationBell";
import { NotificationDashboard } from "./NotificationDashboard";

interface Props {
  sessions: TerminalSession[];
  activeSession: TerminalSession | null;
  activeSessionId: string | null;
  isPinned: boolean;
  onAddSession: () => void;
  onRemoveSession: (id: string) => void;
  onSetActive: (id: string) => void;
  onTogglePin: () => void;
  onToggleExpand: () => void;
}

export function PanelContent({
  sessions,
  activeSession,
  activeSessionId,
  isPinned,
  onAddSession,
  onRemoveSession,
  onSetActive,
  onTogglePin,
  onToggleExpand,
}: Props) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);

  return (
    <div className="panel">
      {/* Drag handle */}
      <div className="panel-drag-handle" onDoubleClick={onToggleExpand} />

      {/* Control bar */}
      <div className="panel-controls">
        <button
          className={`pin-btn ${isPinned ? "pinned" : ""}`}
          onClick={onTogglePin}
          title={isPinned ? "Unpin (auto-hide on blur)" : "Pin (stay visible)"}
        >
          📌
        </button>

        <SessionTabBar
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSetActive={onSetActive}
          onRemoveSession={onRemoveSession}
          onAddSession={onAddSession}
        />

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <NotificationBell
            onClick={() => setNotificationsOpen(!notificationsOpen)}
          />
          <button
            className="settings-btn"
            onClick={() => setSettingsOpen(true)}
            title="Settings"
          >
            ⚙
          </button>
        </div>
      </div>

      {/* Notification dashboard overlay */}
      {notificationsOpen && (
        <NotificationDashboard onClose={() => setNotificationsOpen(false)} />
      )}

      {/* Permission queue */}
      <PermissionQueue />

      {/* Checkpoint bar */}
      {activeSession && activeSession.projectPath && (
        <CheckpointBar
          projectPath={activeSession.projectPath}
          projectName={activeSession.projectName}
        />
      )}

      {/* Terminal area */}
      <div className="panel-terminal">
        {activeSession ? (
          <TerminalView
            key={`${activeSession.id}-${activeSession.generation}`}
            sessionId={activeSession.id}
            generation={activeSession.generation}
          />
        ) : (
          <div className="panel-empty">
            <p>No active session</p>
            <button onClick={onAddSession}>Create New Session</button>
          </div>
        )}
      </div>

      <SettingsDialog
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
