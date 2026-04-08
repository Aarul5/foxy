import React, { useEffect, useState, useRef } from "react";

interface MascotState {
  currentNodeId: string;
  currentNodeName: string;
  inputs: Record<string, boolean | number>;
  activeEdgeId: string | null;
  isPlaying: boolean;
}

const SIZE_MAP: Record<string, number> = {
  S: 64,
  M: 96,
  L: 128,
  XL: 192,
};

const NODE_COLORS: Record<string, string> = {
  idle: "#6c63ff",
  working: "#f59e0b",
  alert: "#ef4444",
  compacting: "#6b7280",
};

export const MascotOverlay: React.FC = () => {
  const [state, setState] = useState<MascotState | null>(null);
  const [size, setSize] = useState(96);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    window.notchy.getMascotState().then((s: MascotState) => setState(s));

    const unsub = window.notchy.onMascotState((s: MascotState) => setState(s));

    // Get overlay size from settings
    window.notchy.getSettings().then((settings: any) => {
      setSize(SIZE_MAP[settings.overlaySize] || 96);
    });

    const unsubSettings = window.notchy.onSettingsChanged((settings: any) => {
      setSize(SIZE_MAP[settings.overlaySize] || 96);
    });

    return () => {
      unsub();
      unsubSettings();
    };
  }, []);

  if (!state) return null;

  const color = NODE_COLORS[state.currentNodeId] || "#6c63ff";
  const isWorking = state.inputs["agent::isWorking"] === true;
  const isAlert = state.inputs["agent::isAlert"] === true;

  return (
    <div
      ref={containerRef}
      onClick={() => window.notchy.mascotClicked()}
      onMouseEnter={() => window.notchy.mascotHover(true)}
      onMouseLeave={() => window.notchy.mascotHover(false)}
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        background: `radial-gradient(circle at 30% 30%, ${color}40, ${color}10)`,
        border: `2px solid ${color}60`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        position: "relative",
        transition: "all 0.3s ease",
        animation: isWorking
          ? "pulse 1.5s ease-in-out infinite"
          : isAlert
            ? "shake 0.5s ease-in-out infinite"
            : "none",
      }}
    >
      {/* Mascot face - simple animated representation */}
      <div style={{ fontSize: size * 0.4, lineHeight: 1 }}>
        {isAlert ? "\u{1F440}" : isWorking ? "\u{1F4BB}" : "\u{1F60A}"}
      </div>

      {/* State label */}
      <div
        style={{
          position: "absolute",
          bottom: -4,
          left: "50%",
          transform: "translateX(-50%)",
          background: color,
          color: "#fff",
          fontSize: 9,
          fontWeight: 700,
          padding: "1px 6px",
          borderRadius: 8,
          whiteSpace: "nowrap",
          textTransform: "uppercase",
          letterSpacing: 0.5,
        }}
      >
        {state.currentNodeName}
      </div>

      {/* Alert pulse ring */}
      {isAlert && (
        <div
          style={{
            position: "absolute",
            inset: -4,
            borderRadius: "50%",
            border: "2px solid #ef4444",
            animation: "ping 1s cubic-bezier(0, 0, 0.2, 1) infinite",
            opacity: 0.75,
          }}
        />
      )}

      <style>{`
        @keyframes pulse {
          0%, 100% { transform: scale(1); }
          50% { transform: scale(1.05); }
        }
        @keyframes shake {
          0%, 100% { transform: rotate(0deg); }
          25% { transform: rotate(-3deg); }
          75% { transform: rotate(3deg); }
        }
        @keyframes ping {
          0% { transform: scale(1); opacity: 0.75; }
          100% { transform: scale(1.3); opacity: 0; }
        }
      `}</style>
    </div>
  );
};
