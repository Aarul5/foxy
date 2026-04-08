import React, { useEffect, useState, useRef, useCallback } from "react";
import { createRoot } from "react-dom/client";

declare global {
  interface Window {
    notchy: any;
  }
}

interface MascotAssets {
  image?: string;
  transparentImage?: string;
  video?: string;
  transparentVideoWebm?: string;
  localPath?: string;
  localVideoPath?: string;
}

interface MascotState {
  currentNodeId: string;
  currentNodeName: string;
  inputs: Record<string, boolean | number>;
  activeEdgeId: string | null;
  isPlaying: boolean;
  nodeAssets?: MascotAssets;
  edgeAssets?: MascotAssets;
}

interface PendingPermission {
  id: string;
  toolName: string;
  inputPreview: string;
  toolInput: Record<string, any>;
  suggestions: any[];
}

const NODE_COLORS: Record<string, string> = {
  idle: "#6c63ff",
  working: "#f59e0b",
  thinking: "#f59e0b",
  "needs-attention": "#ef4444",
  "needs attention": "#ef4444",
  alert: "#ef4444",
  compacting: "#6b7280",
};

const EMOJI_FALLBACK: Record<string, string> = {
  idle: "\u{1F60A}",
  working: "\u{1F4BB}",
  thinking: "\u{1F914}",
  "needs-attention": "\u{1F440}",
  "needs attention": "\u{1F440}",
  alert: "\u{1F440}",
  compacting: "\u{23F3}",
};

function MascotApp() {
  const [mascotState, setMascotState] = useState<MascotState | null>(null);
  const [permissions, setPermissions] = useState<PendingPermission[]>([]);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [autoApprove, setAutoApprove] = useState(false);
  const [autoApproveDelay, setAutoApproveDelay] = useState(10);
  const videoRef = useRef<HTMLVideoElement>(null);
  const prevEdgeId = useRef<string | null>(null);
  const dragRef = useRef<{ startX: number; startY: number } | null>(null);

  // Init
  useEffect(() => {
    if (!window.notchy) return;

    // Load auto-approve setting
    window.notchy.getSettings().then((s: any) => {
      setAutoApprove(s?.autoApproveEnabled ?? false);
      setAutoApproveDelay(s?.autoApproveDelay ?? 10);
    });
    const unsubSettings = window.notchy.onSettingsChanged((s: any) => {
      setAutoApprove(s?.autoApproveEnabled ?? false);
      setAutoApproveDelay(s?.autoApproveDelay ?? 10);
    });

    window.notchy.getMascotState().then((s: MascotState) => setMascotState(s));
    window.notchy
      .getPermissions()
      .then((d: any) => setPermissions(d.queue || []));

    const unsubMascot = window.notchy.onMascotState((s: MascotState) =>
      setMascotState(s),
    );
    const unsubPerm = window.notchy.onPermissionChanged(
      (q: PendingPermission[]) => setPermissions(q),
    );

    return () => {
      unsubMascot();
      unsubPerm();
      unsubSettings();
    };
  }, []);

  // Play video when edge changes (loop or transition)
  useEffect(() => {
    if (!mascotState?.activeEdgeId) return;
    if (mascotState.activeEdgeId === prevEdgeId.current) return;

    const edgeAssets = mascotState.edgeAssets;
    const url =
      edgeAssets?.localVideoPath ||
      edgeAssets?.transparentVideoWebm ||
      edgeAssets?.video;

    if (url && videoRef.current) {
      videoRef.current.loop = true;
      videoRef.current.src = url;
      videoRef.current
        .play()
        .then(() => setVideoPlaying(true))
        .catch(() => setVideoPlaying(false));
    } else {
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.removeAttribute("src");
      }
      setVideoPlaying(false);
    }

    // Reset image error state on node change
    setImgError(false);
    prevEdgeId.current = mascotState.activeEdgeId;
  }, [mascotState?.activeEdgeId]);

  // Drag handlers
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest(".speech-bubble")) return; // Don't drag from bubble
    e.preventDefault();
    dragRef.current = { startX: e.screenX, startY: e.screenY };

    const handleMouseMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = ev.screenX - dragRef.current.startX;
      const dy = ev.screenY - dragRef.current.startY;
      dragRef.current = { startX: ev.screenX, startY: ev.screenY };
      window.notchy.mascotDragMove(dx, dy);
    };

    const handleMouseUp = () => {
      dragRef.current = null;
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  }, []);

  const handleVideoEnd = () => setVideoPlaying(false);

  if (!mascotState) {
    return (
      <div className="mascot-app">
        <div
          className="mascot-character"
          style={{ background: "rgba(108,99,255,0.3)", borderRadius: "50%" }}
        >
          <span className="mascot-emoji">{"\u{23F3}"}</span>
        </div>
      </div>
    );
  }

  // Use node name (lowercase) for color/emoji lookup — works with both UUID and simple IDs
  const nodeLookup = (
    mascotState.currentNodeName || mascotState.currentNodeId
  ).toLowerCase();
  const color = NODE_COLORS[nodeLookup] || "#6c63ff";
  const isWorking =
    mascotState.inputs["agent::isWorking"] === true ||
    mascotState.inputs["claudeCode::isWorking"] === true;
  const isAlert =
    mascotState.inputs["agent::isAlert"] === true ||
    mascotState.inputs["claudeCode::isAlert"] === true;
  const hasAssets = !!(
    mascotState.nodeAssets?.localPath ||
    mascotState.nodeAssets?.transparentImage ||
    mascotState.nodeAssets?.image
  );
  const imageUrl =
    mascotState.nodeAssets?.localPath ||
    mascotState.nodeAssets?.transparentImage ||
    mascotState.nodeAssets?.image;
  const topPerm = permissions[0] || null;

  return (
    <div className="mascot-app">
      {/* Speech bubble — above mascot */}
      {topPerm && (
        <SpeechBubble
          permission={topPerm}
          queueSize={permissions.length}
          autoApprove={autoApprove}
          autoApproveDelay={autoApproveDelay}
          onAllow={(id) => window.notchy.permissionAction(id, "approve")}
          onDeny={(id) => window.notchy.permissionAction(id, "deny")}
          onDismiss={(id) => window.notchy.permissionAction(id, "defer")}
        />
      )}

      {/* State badge */}
      <div className="mascot-state-badge" style={{ background: color }}>
        {mascotState.currentNodeName}
      </div>

      {/* Mascot character */}
      <div
        className={`mascot-character ${hasAssets && !imgError ? "has-assets" : ""}`}
        style={
          !hasAssets || imgError
            ? {
                background: `radial-gradient(circle at 30% 30%, ${color}40, ${color}15)`,
                border: `2px solid ${color}50`,
                animation: isWorking
                  ? "pulse 1.5s ease-in-out infinite"
                  : isAlert
                    ? "shake 0.5s ease-in-out infinite"
                    : "none",
              }
            : undefined
        }
        onMouseDown={handleMouseDown}
        onClick={() => window.notchy?.mascotClicked()}
      >
        {/* Video — always in DOM, visibility controlled by opacity */}
        <video
          ref={videoRef}
          className="mascot-video"
          onEnded={handleVideoEnd}
          onPlay={() => setVideoPlaying(true)}
          onError={() => setVideoPlaying(false)}
          style={{ opacity: videoPlaying ? 1 : 0 }}
          muted
          playsInline
        />

        {/* Static image — shown when video not playing */}
        {!videoPlaying && hasAssets && imageUrl && !imgError && (
          <img
            className="mascot-image"
            src={imageUrl}
            alt={mascotState.currentNodeName}
            draggable={false}
            onError={() => setImgError(true)}
          />
        )}

        {/* Emoji fallback — shown when no assets or assets failed */}
        {!videoPlaying && (!hasAssets || imgError) && (
          <span className="mascot-emoji">
            {EMOJI_FALLBACK[nodeLookup] || "\u{1F60A}"}
          </span>
        )}

        {/* Alert ring */}
        {isAlert && (!hasAssets || imgError) && (
          <div className="mascot-alert-ring" />
        )}
      </div>
    </div>
  );
}

function SpeechBubble({
  permission,
  queueSize,
  autoApprove,
  autoApproveDelay,
  onAllow,
  onDeny,
  onDismiss,
}: {
  permission: PendingPermission;
  queueSize: number;
  autoApprove: boolean;
  autoApproveDelay: number;
  onAllow: (id: string) => void;
  onDeny: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const [countdown, setCountdown] = useState(autoApproveDelay);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Countdown timer for auto-approve
  useEffect(() => {
    if (!autoApprove) return;
    setCountdown(autoApproveDelay);

    timerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          // Auto-approve
          if (timerRef.current) clearInterval(timerRef.current);
          onAllow(permission.id);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [autoApprove, autoApproveDelay, permission.id]);

  const handleAllow = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    onAllow(permission.id);
  };

  const handleDeny = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    onDeny(permission.id);
  };

  return (
    <div className="speech-bubble">
      {/* Top row: tool badge + close */}
      <div className="bubble-top">
        <span className="bubble-tool-badge">{permission.toolName}</span>
        <div className="bubble-top-actions">
          <button
            className="bubble-icon-btn"
            onClick={() => {
              if (timerRef.current) clearInterval(timerRef.current);
              onDismiss(permission.id);
            }}
            title="Dismiss"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      {/* Command preview */}
      {permission.inputPreview && permission.inputPreview !== "{}" && (
        <div className="bubble-preview" title={permission.inputPreview}>
          {permission.inputPreview}
        </div>
      )}

      {/* Action buttons */}
      <div className="bubble-actions">
        <button className="btn-allow" onClick={handleAllow}>
          {autoApprove ? (
            <>
              Allow
              <span className="btn-countdown">({countdown}s)</span>
            </>
          ) : (
            "Allow"
          )}
        </button>
        <button className="btn-deny" onClick={handleDeny}>
          Deny
        </button>
      </div>

      {/* Always allow option */}
      <button className="btn-always" onClick={handleAllow}>
        Always allow in this project
      </button>

      {queueSize > 1 && <div className="bubble-queue">{queueSize} pending</div>}
    </div>
  );
}

// Mount
const rootEl = document.getElementById("notch-root");
if (rootEl) {
  createRoot(rootEl).render(<MascotApp />);
}
