import React, { useEffect, useState, useRef } from 'react';

interface MascotAssets {
  image?: string;
  transparentImage?: string;
  video?: string;
  transparentVideoWebm?: string;
  transparentVideoMov?: string;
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

const SIZE_MAP: Record<string, number> = {
  S: 64,
  M: 96,
  L: 128,
  XL: 192,
};

const NODE_COLORS: Record<string, string> = {
  idle: '#6c63ff',
  working: '#f59e0b',
  thinking: '#f59e0b',
  'needs-attention': '#ef4444',
  alert: '#ef4444',
  compacting: '#6b7280',
};

const EMOJI_FALLBACK: Record<string, string> = {
  idle: '\u{1F60A}',
  working: '\u{1F4BB}',
  thinking: '\u{1F914}',
  'needs-attention': '\u{1F440}',
  alert: '\u{1F440}',
  compacting: '\u{23F3}',
};

export const MascotOverlay: React.FC = () => {
  const [state, setState] = useState<MascotState | null>(null);
  const [size, setSize] = useState(96);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const prevEdgeId = useRef<string | null>(null);

  useEffect(() => {
    window.notchy.getMascotState().then((s: MascotState) => setState(s));
    const unsub = window.notchy.onMascotState((s: MascotState) => setState(s));

    window.notchy.getSettings().then((settings: any) => {
      setSize(SIZE_MAP[settings.overlaySize] || 96);
    });
    const unsubSettings = window.notchy.onSettingsChanged((settings: any) => {
      setSize(SIZE_MAP[settings.overlaySize] || 96);
    });

    return () => { unsub(); unsubSettings(); };
  }, []);

  // Play transition video when edge changes
  useEffect(() => {
    if (!state) return;
    if (state.activeEdgeId && state.activeEdgeId !== prevEdgeId.current) {
      const videoUrl = getVideoUrl(state.edgeAssets);
      if (videoUrl && videoRef.current) {
        videoRef.current.src = videoUrl;
        videoRef.current.play().catch(() => {});
        setIsTransitioning(true);
      }
    }
    prevEdgeId.current = state.activeEdgeId;
  }, [state?.activeEdgeId]);

  if (!state) return null;

  const color = NODE_COLORS[state.currentNodeId] || '#6c63ff';
  const isWorking = state.inputs['agent::isWorking'] === true;
  const isAlert = state.inputs['agent::isAlert'] === true;
  const hasRealAssets = !!(state.nodeAssets?.transparentImage || state.nodeAssets?.image || state.nodeAssets?.localPath);
  const nodeImageUrl = getImageUrl(state.nodeAssets);

  const handleVideoEnd = () => {
    setIsTransitioning(false);
  };

  return (
    <div
      onClick={() => window.notchy.mascotClicked()}
      onMouseEnter={() => window.notchy.mascotHover(true)}
      onMouseLeave={() => window.notchy.mascotHover(false)}
      style={{
        width: size,
        height: size,
        borderRadius: hasRealAssets ? 0 : '50%',
        background: hasRealAssets ? 'transparent' : `radial-gradient(circle at 30% 30%, ${color}40, ${color}10)`,
        border: hasRealAssets ? 'none' : `2px solid ${color}60`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'pointer',
        position: 'relative',
        transition: 'all 0.3s ease',
        overflow: 'hidden',
        animation: !hasRealAssets
          ? (isWorking ? 'mascot-pulse 1.5s ease-in-out infinite' : isAlert ? 'mascot-shake 0.5s ease-in-out infinite' : 'none')
          : 'none',
      }}
    >
      {/* Transition video (plays on state change, then hides) */}
      <video
        ref={videoRef}
        onEnded={handleVideoEnd}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          display: isTransitioning ? 'block' : 'none',
          pointerEvents: 'none',
        }}
        muted
        playsInline
      />

      {/* Static state image or emoji fallback */}
      {!isTransitioning && (
        hasRealAssets && nodeImageUrl ? (
          <img
            src={nodeImageUrl}
            alt={state.currentNodeName}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              pointerEvents: 'none',
            }}
            draggable={false}
          />
        ) : (
          <div style={{ fontSize: size * 0.4, lineHeight: 1 }}>
            {EMOJI_FALLBACK[state.currentNodeId] || '\u{1F60A}'}
          </div>
        )
      )}

      {/* State label */}
      <div
        style={{
          position: 'absolute',
          bottom: hasRealAssets ? -6 : -4,
          left: '50%',
          transform: 'translateX(-50%)',
          background: color,
          color: '#fff',
          fontSize: 8,
          fontWeight: 700,
          padding: '1px 6px',
          borderRadius: 8,
          whiteSpace: 'nowrap',
          textTransform: 'uppercase',
          letterSpacing: 0.5,
          opacity: 0.9,
        }}
      >
        {state.currentNodeName}
      </div>

      {/* Alert pulse ring (only when no real assets) */}
      {isAlert && !hasRealAssets && (
        <div
          style={{
            position: 'absolute',
            inset: -4,
            borderRadius: '50%',
            border: '2px solid #ef4444',
            animation: 'mascot-ping 1s cubic-bezier(0, 0, 0.2, 1) infinite',
            opacity: 0.75,
          }}
        />
      )}

      <style>{`
        @keyframes mascot-pulse {
          0%, 100% { transform: scale(1); }
          50% { transform: scale(1.05); }
        }
        @keyframes mascot-shake {
          0%, 100% { transform: rotate(0deg); }
          25% { transform: rotate(-3deg); }
          75% { transform: rotate(3deg); }
        }
        @keyframes mascot-ping {
          0% { transform: scale(1); opacity: 0.75; }
          100% { transform: scale(1.3); opacity: 0; }
        }
      `}</style>
    </div>
  );
};

/** Pick the best image URL: prefer local cached → transparent → opaque */
function getImageUrl(assets?: MascotAssets): string | null {
  if (!assets) return null;
  return assets.localPath || assets.transparentImage || assets.image || null;
}

/** Pick the best video URL: prefer local cached → webm → mp4 */
function getVideoUrl(assets?: MascotAssets): string | null {
  if (!assets) return null;
  return assets.localVideoPath || assets.transparentVideoWebm || assets.video || null;
}
