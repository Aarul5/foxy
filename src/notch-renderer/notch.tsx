import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { TerminalStatus } from "../shared/types";
import { MascotOverlay } from "./MascotOverlay";
import { PermissionToast } from "./PermissionToast";
import { SessionSwitcher } from "./SessionSwitcher";
import { SessionFinishedToast } from "./SessionFinishedToast";

declare global {
  interface Window {
    notchy: any;
  }
}

function NotchApp() {
  const [status, setStatus] = useState<TerminalStatus>(TerminalStatus.Idle);
  const [isHovering, setIsHovering] = useState(false);

  useEffect(() => {
    const unsubStatus = window.notchy.onNotchStatus((s: TerminalStatus) =>
      setStatus(s),
    );
    const unsubHover = window.notchy.onNotchHover(() => setIsHovering(true));
    const unsubHoverEnd = window.notchy.onNotchHoverEnd(() =>
      setIsHovering(false),
    );
    return () => {
      unsubStatus();
      unsubHover();
      unsubHoverEnd();
    };
  }, []);

  const handleClick = () => {
    window.notchy.notchClick();
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 6,
      }}
    >
      {/* Main notch pill + mascot row */}
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {/* Mascot */}
        <MascotOverlay />

        {/* Notch pill */}
        <div
          className={`notch-pill ${isHovering ? "notch-hover" : ""} notch-${status}`}
          onClick={handleClick}
        >
          {/* Ear left */}
          <div className="notch-ear notch-ear-left" />

          {/* Status indicator */}
          <div className="notch-content">
            <StatusDot status={status} />
            {isHovering && (
              <span className="notch-label">{statusLabel(status)}</span>
            )}
          </div>

          {/* Ear right */}
          <div className="notch-ear notch-ear-right" />
        </div>
      </div>

      {/* Overlays below the notch */}
      <PermissionToast />
      <SessionSwitcher />
      <SessionFinishedToast />
    </div>
  );
}

function StatusDot({ status }: { status: TerminalStatus }) {
  switch (status) {
    case TerminalStatus.Working:
      return (
        <div className="notch-spinner">
          <svg viewBox="0 0 20 20" width="14" height="14">
            <circle
              cx="10"
              cy="10"
              r="7"
              fill="none"
              stroke="#6c63ff"
              strokeWidth="2.5"
              strokeDasharray="30 14"
              strokeLinecap="round"
            >
              <animateTransform
                attributeName="transform"
                type="rotate"
                from="0 10 10"
                to="360 10 10"
                dur="0.8s"
                repeatCount="indefinite"
              />
            </circle>
          </svg>
        </div>
      );
    case TerminalStatus.WaitingForInput:
      return <div className="notch-dot notch-dot-waiting" />;
    case TerminalStatus.TaskCompleted:
      return <div className="notch-dot notch-dot-complete" />;
    case TerminalStatus.Interrupted:
      return <div className="notch-dot notch-dot-error" />;
    default:
      return <div className="notch-dot notch-dot-idle" />;
  }
}

function statusLabel(status: TerminalStatus): string {
  switch (status) {
    case TerminalStatus.Working:
      return "Working...";
    case TerminalStatus.WaitingForInput:
      return "Needs input";
    case TerminalStatus.TaskCompleted:
      return "Done";
    case TerminalStatus.Interrupted:
      return "Interrupted";
    default:
      return "Notchy";
  }
}

const root = createRoot(document.getElementById("notch-root")!);
root.render(<NotchApp />);
