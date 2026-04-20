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
  projectName?: string;
}

interface SizeInfo {
  sizeKey: string;
  baseWidth: number;
  baseHeight: number;
  bubbleWidth: number;
  hasBubble: boolean;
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
  const [sizeInfo, setSizeInfo] = useState<SizeInfo | null>(null);
  // Only show 5s loading on cold start, not on page reloads from window recreation
  const lastLoadingTs = parseInt(
    localStorage.getItem("notchy-loading-ts") || "0",
  );
  const isColdStart = Date.now() - lastLoadingTs > 5 * 60 * 1000;
  const [loadingDone, setLoadingDone] = useState(!isColdStart);
  const videoRef = useRef<HTMLVideoElement>(null);
  const prevEdgeId = useRef<string | null>(null);
  const dragRef = useRef<{ startX: number; startY: number } | null>(null);

  // Show loading video for 5 seconds on cold start only
  useEffect(() => {
    if (!isColdStart) return;
    const timer = setTimeout(() => {
      setLoadingDone(true);
      localStorage.setItem("notchy-loading-ts", String(Date.now()));
    }, 5000);
    return () => clearTimeout(timer);
  }, []);

  // Init
  useEffect(() => {
    console.log(
      "[AUDIT:RENDER] MascotApp mounted. window.notchy exists:",
      !!window.notchy,
    );
    if (!window.notchy) {
      console.log(
        "[AUDIT:RENDER] ERROR: window.notchy is undefined — preload may not have loaded!",
      );
      return;
    }

    // Load size info
    window.notchy.getSizeInfo().then((info: SizeInfo) => {
      console.log("[AUDIT:RENDER] getSizeInfo returned:", JSON.stringify(info));
      setSizeInfo(info);
    });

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
      (q: PendingPermission[]) => {
        setPermissions(q);
        // Re-fetch size info when permissions change (window may have resized)
        window.notchy.getSizeInfo().then((info: SizeInfo) => setSizeInfo(info));
      },
    );

    return () => {
      unsubMascot();
      unsubPerm();
      unsubSettings();
    };
  }, []);

  // Play video when edge changes — debounced to prevent flicker from
  // rapid back-to-back edge changes (transition edge → loop edge).
  const pendingEdgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!mascotState?.activeEdgeId) return;
    if (mascotState.activeEdgeId === prevEdgeId.current) return;

    const edgeId = mascotState.activeEdgeId;
    const edgeAssets = mascotState.edgeAssets;
    const url =
      edgeAssets?.localVideoPath ||
      edgeAssets?.transparentVideoWebm ||
      edgeAssets?.video;

    console.log(
      "[AUDIT:RENDER] Edge changed:",
      JSON.stringify({
        edgeId,
        prevEdgeId: prevEdgeId.current,
        videoUrl: url || "(none)",
        hasVideoRef: !!videoRef.current,
      }),
    );

    // Cancel any pending video switch
    if (pendingEdgeTimer.current) {
      clearTimeout(pendingEdgeTimer.current);
    }

    // Debounce: wait 80ms before acting. If another edge arrives in that window,
    // only the final one triggers the video change. This prevents the flicker
    // when a transition edge is immediately followed by a loop edge.
    pendingEdgeTimer.current = setTimeout(() => {
      pendingEdgeTimer.current = null;

      if (url && videoRef.current) {
        videoRef.current.loop = true;
        videoRef.current.src = url;
        console.log(
          "[AUDIT:RENDER] Setting video src and calling play():",
          url,
        );
        videoRef.current
          .play()
          .then(() => {
            console.log("[AUDIT:RENDER] video.play() resolved — playing");
            setVideoPlaying(true);
          })
          .catch((err) => {
            console.log(
              "[AUDIT:RENDER] video.play() REJECTED:",
              err?.message || err,
            );
            setVideoPlaying(false);
          });
      } else {
        console.log(
          "[AUDIT:RENDER] No video URL or no videoRef — stopping video",
        );
        if (videoRef.current) {
          videoRef.current.pause();
          videoRef.current.removeAttribute("src");
        }
        setVideoPlaying(false);
      }
    }, 80);

    setImgError(false);
    prevEdgeId.current = mascotState.activeEdgeId;
  }, [mascotState?.activeEdgeId]);

  // Drag handlers
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest(".speech-bubble")) return;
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

  // AUDIT: log ALL renderer state changes to console (piped to audit log via main process)
  useEffect(() => {
    if (mascotState) {
      console.log(
        "[AUDIT:RENDER] mascotState updated:",
        JSON.stringify({
          nodeName: mascotState.currentNodeName,
          nodeId: mascotState.currentNodeId,
          edgeId: mascotState.activeEdgeId,
          isPlaying: mascotState.isPlaying,
          videoPlaying,
          imgError,
          hasNodeAssets: !!(
            mascotState.nodeAssets?.localPath ||
            mascotState.nodeAssets?.transparentImage ||
            mascotState.nodeAssets?.image
          ),
          nodeAssetLocalPath: mascotState.nodeAssets?.localPath || "(none)",
          nodeAssetTransparent:
            mascotState.nodeAssets?.transparentImage || "(none)",
          nodeAssetImage: mascotState.nodeAssets?.image || "(none)",
          hasEdgeAssets: !!(
            mascotState.edgeAssets?.transparentVideoWebm ||
            mascotState.edgeAssets?.video ||
            (mascotState.edgeAssets as any)?.localVideoPath
          ),
          edgeVideoWebm:
            mascotState.edgeAssets?.transparentVideoWebm || "(none)",
          edgeVideo: mascotState.edgeAssets?.video || "(none)",
          edgeLocalVideo:
            (mascotState.edgeAssets as any)?.localVideoPath || "(none)",
          inputs: {
            isWorking: mascotState.inputs["agent::isWorking"],
            isIdle: mascotState.inputs["agent::isIdle"],
            isAlert: mascotState.inputs["agent::isAlert"],
          },
        }),
      );
    } else {
      console.log("[AUDIT:RENDER] mascotState is NULL — waiting for data");
    }
  }, [mascotState, videoPlaying, imgError]);

  // AUDIT: log permission changes
  useEffect(() => {
    console.log(
      "[AUDIT:RENDER] permissions changed:",
      JSON.stringify({
        count: permissions.length,
        tools: permissions.map((p) => p.toolName),
      }),
    );
  }, [permissions]);

  // AUDIT: log sizeInfo changes
  useEffect(() => {
    console.log("[AUDIT:RENDER] sizeInfo changed:", JSON.stringify(sizeInfo));
  }, [sizeInfo]);

  if (!mascotState || !loadingDone) {
    return (
      <div className="mascot-app">
        <div className="mascot-character has-assets">
          <div className="mascot-loading">
            <div className="mascot-loading-dot" />
            <div className="mascot-loading-dot" />
            <div className="mascot-loading-dot" />
          </div>
        </div>
      </div>
    );
  }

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
  const sessionCount =
    (mascotState.inputs["agent::sessionCount"] as number) ||
    (mascotState.inputs["claudeCode::sessionCount"] as number) ||
    0;

  // Responsive bubble width from window size info
  const bubbleWidth = sizeInfo?.bubbleWidth || 200;

  return (
    <div className="mascot-app">
      {/* Speech bubble — above mascot */}
      {topPerm && (
        <SpeechBubble
          permission={topPerm}
          queueSize={permissions.length}
          autoApprove={autoApprove}
          autoApproveDelay={autoApproveDelay}
          bubbleWidth={bubbleWidth}
          onAllow={(id) => window.notchy.permissionAction(id, "approve")}
          onDeny={(id) => window.notchy.permissionAction(id, "deny")}
          onDismiss={(id) => window.notchy.permissionAction(id, "defer")}
        />
      )}

      {/* State badge */}
      <div className="mascot-state-badge" style={{ background: color }}>
        {mascotState.currentNodeName}
        {sessionCount > 1 && (
          <span
            className="session-count"
            title={`${sessionCount} active sessions`}
          >
            {sessionCount}
          </span>
        )}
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
        {/* Video — shown when playing (replaces image completely) */}
        <video
          ref={videoRef}
          className="mascot-video"
          onEnded={() => {
            console.log("[AUDIT:RENDER] video onEnded");
            handleVideoEnd();
          }}
          onPlay={() => {
            console.log("[AUDIT:RENDER] video onPlay fired");
            setVideoPlaying(true);
          }}
          onError={(e) => {
            console.log(
              "[AUDIT:RENDER] video onError:",
              (e.target as HTMLVideoElement).error?.message,
            );
            setVideoPlaying(false);
          }}
          onLoadedData={() => {
            console.log(
              "[AUDIT:RENDER] video onLoadedData — video data loaded",
            );
          }}
          onCanPlay={() => {
            console.log("[AUDIT:RENDER] video onCanPlay — ready to play");
          }}
          style={{ opacity: videoPlaying ? 1 : 0 }}
          muted
          playsInline
        />

        {/* Static image — only shown when video is NOT playing */}
        {hasAssets && imageUrl && !imgError && !videoPlaying && (
          <img
            className="mascot-image"
            src={imageUrl}
            alt={mascotState.currentNodeName}
            draggable={false}
            onLoad={() => {
              console.log("[AUDIT:RENDER] image onLoad SUCCESS:", imageUrl);
            }}
            onError={() => {
              console.log("[AUDIT:RENDER] image onError FAILED:", imageUrl);
              setImgError(true);
            }}
          />
        )}

        {/* Emoji fallback — only when no assets at all */}
        {(!hasAssets || imgError) && (
          <span className="mascot-emoji">
            {EMOJI_FALLBACK[nodeLookup] || "\u{1F60A}"}
          </span>
        )}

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
  bubbleWidth,
  onAllow,
  onDeny,
  onDismiss,
}: {
  permission: PendingPermission;
  queueSize: number;
  autoApprove: boolean;
  autoApproveDelay: number;
  bubbleWidth: number;
  onAllow: (id: string) => void;
  onDeny: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const [countdown, setCountdown] = useState(autoApproveDelay);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!autoApprove) return;
    setCountdown(autoApproveDelay);

    timerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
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
    <div className="speech-bubble" style={{ width: bubbleWidth }}>
      {/* Project name — shows which terminal session */}
      {permission.projectName && (
        <div className="bubble-project">{permission.projectName}</div>
      )}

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

      {/* Always allow */}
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
