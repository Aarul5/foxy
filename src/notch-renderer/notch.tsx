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
  alert: "#ef4444",
  compacting: "#6b7280",
};

const EMOJI_FALLBACK: Record<string, string> = {
  idle: "\u{1F60A}",
  working: "\u{1F4BB}",
  thinking: "\u{1F914}",
  "needs-attention": "\u{1F440}",
  alert: "\u{1F440}",
  compacting: "\u{23F3}",
};

function MascotApp() {
  const [mascotState, setMascotState] = useState<MascotState | null>(null);
  const [permissions, setPermissions] = useState<PendingPermission[]>([]);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const prevEdgeId = useRef<string | null>(null);
  const dragRef = useRef<{ startX: number; startY: number } | null>(null);

  // Init
  useEffect(() => {
    if (!window.notchy) return;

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
      // Check if this is a loop edge (source === target means loop)
      const isLoop =
        mascotState.edgeAssets?.transparentVideoWebm?.includes(
          mascotState.currentNodeId,
        ) || false;
      videoRef.current.loop = true; // Always loop — Masko videos are short clips
      videoRef.current.src = url;
      videoRef.current.play().catch(() => {});
      setIsTransitioning(true);
    }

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

  const handleVideoEnd = () => setIsTransitioning(false);

  if (!mascotState) {
    return (
      <div className="mascot-app">
        <div
          className="mascot-character"
          style={{ background: "rgba(108,99,255,0.2)", borderRadius: "50%" }}
        >
          <span className="mascot-emoji">{"\u{23F3}"}</span>
        </div>
      </div>
    );
  }

  const color = NODE_COLORS[mascotState.currentNodeId] || "#6c63ff";
  const isWorking = mascotState.inputs["agent::isWorking"] === true;
  const isAlert = mascotState.inputs["agent::isAlert"] === true;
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
      {/* Mascot character */}
      <div
        className={`mascot-character ${hasAssets ? "has-assets" : ""}`}
        style={
          !hasAssets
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
        {/* Transition video */}
        <video
          ref={videoRef}
          className="mascot-video"
          onEnded={handleVideoEnd}
          style={{ display: isTransitioning ? "block" : "none" }}
          muted
          playsInline
        />

        {/* Static image or emoji */}
        {!isTransitioning &&
          (hasAssets && imageUrl ? (
            <img
              className="mascot-image"
              src={imageUrl}
              alt={mascotState.currentNodeName}
              draggable={false}
            />
          ) : (
            <span className="mascot-emoji">
              {EMOJI_FALLBACK[mascotState.currentNodeId] || "\u{1F60A}"}
            </span>
          ))}

        {/* Alert ring */}
        {isAlert && !hasAssets && <div className="mascot-alert-ring" />}
      </div>

      {/* State badge */}
      <div className="mascot-state-badge" style={{ background: color }}>
        {mascotState.currentNodeName}
      </div>

      {/* Speech bubble for permissions */}
      {topPerm && (
        <SpeechBubble
          permission={topPerm}
          queueSize={permissions.length}
          onAllow={(id) => window.notchy.permissionAction(id, "approve")}
          onDeny={(id) => window.notchy.permissionAction(id, "deny")}
          onLater={(id) => window.notchy.permissionAction(id, "defer")}
        />
      )}
    </div>
  );
}

function SpeechBubble({
  permission,
  queueSize,
  onAllow,
  onDeny,
  onLater,
}: {
  permission: PendingPermission;
  queueSize: number;
  onAllow: (id: string) => void;
  onDeny: (id: string) => void;
  onLater: (id: string) => void;
}) {
  return (
    <div className="speech-bubble">
      <div className="bubble-tool">
        <span>{permission.toolName}</span>
      </div>
      <div className="bubble-preview" title={permission.inputPreview}>
        {permission.inputPreview}
      </div>
      <div className="bubble-actions">
        <button className="btn-allow" onClick={() => onAllow(permission.id)}>
          Allow
        </button>
        <button className="btn-deny" onClick={() => onDeny(permission.id)}>
          Deny
        </button>
        <button className="btn-later" onClick={() => onLater(permission.id)}>
          Later
        </button>
      </div>
      {queueSize > 1 && (
        <div className="bubble-queue">1 of {queueSize} pending</div>
      )}
    </div>
  );
}

// Mount
const rootEl = document.getElementById("notch-root");
if (rootEl) {
  createRoot(rootEl).render(<MascotApp />);
}
