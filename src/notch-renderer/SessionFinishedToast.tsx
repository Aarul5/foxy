import React, { useEffect, useState } from "react";

interface FinishedSession {
  projectName: string;
  timestamp: number;
}

export const SessionFinishedToast: React.FC = () => {
  const [toast, setToast] = useState<FinishedSession | null>(null);

  useEffect(() => {
    const unsub = window.notchy.onHookEvent((event: any) => {
      if (event.hook_event_name === "SessionEnd") {
        const projectName = event.cwd?.split(/[/\\]/).pop() || "Session";
        setToast({ projectName, timestamp: Date.now() });

        // Auto-dismiss after 5 seconds
        setTimeout(() => {
          setToast(null);
        }, 5000);
      }
    });

    return () => unsub();
  }, []);

  if (!toast) return null;

  return (
    <div
      style={{
        background: "rgba(30, 30, 46, 0.95)",
        border: "1px solid rgba(34, 197, 94, 0.4)",
        borderRadius: 10,
        padding: "8px 14px",
        backdropFilter: "blur(10px)",
        display: "flex",
        alignItems: "center",
        gap: 8,
        animation:
          "slideDown 0.2s ease-out, fadeOut 0.5s ease-in 4.5s forwards",
        cursor: "pointer",
      }}
      onClick={() => setToast(null)}
    >
      <span style={{ fontSize: 14 }}>{"\u2705"}</span>
      <div>
        <div style={{ fontSize: 11, fontWeight: 600, color: "#22c55e" }}>
          Session Finished
        </div>
        <div style={{ fontSize: 10, color: "#999" }}>{toast.projectName}</div>
      </div>

      <style>{`
        @keyframes slideDown {
          from { opacity: 0; transform: translateY(-8px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes fadeOut {
          from { opacity: 1; }
          to { opacity: 0; }
        }
      `}</style>
    </div>
  );
};
