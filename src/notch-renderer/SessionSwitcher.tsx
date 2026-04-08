import React, { useEffect, useState } from "react";

interface SessionEntry {
  id: string;
  projectName: string;
  status: string;
  eventCount: number;
  lastTool?: string;
  isActive: boolean;
}

const STATUS_COLORS: Record<string, string> = {
  idle: "#6c63ff",
  working: "#f59e0b",
  waiting: "#22c55e",
  interrupted: "#ef4444",
  completed: "#22c55e",
};

export const SessionSwitcher: React.FC = () => {
  const [entries, setEntries] = useState<SessionEntry[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const unsubOpen = window.notchy.onSessionSwitcherOpen(
      (data: { entries: SessionEntry[]; selectedIndex: number }) => {
        setEntries(data.entries);
        setSelectedIndex(data.selectedIndex);
        setVisible(true);
      },
    );

    const unsubClose = window.notchy.onSessionSwitcherClose(() => {
      setVisible(false);
    });

    return () => {
      unsubOpen();
      unsubClose();
    };
  }, []);

  if (!visible || entries.length === 0) return null;

  const handleSelect = (id: string) => {
    window.notchy.sessionSwitcherSelect(id);
  };

  return (
    <div
      style={{
        background: "rgba(30, 30, 46, 0.95)",
        border: "1px solid rgba(108, 99, 255, 0.3)",
        borderRadius: 10,
        padding: 6,
        minWidth: 240,
        maxWidth: 360,
        backdropFilter: "blur(10px)",
        animation: "slideDown 0.15s ease-out",
      }}
    >
      <div
        style={{
          fontSize: 10,
          color: "#888",
          padding: "4px 8px 6px",
          borderBottom: "1px solid rgba(255,255,255,0.06)",
          marginBottom: 4,
          letterSpacing: 0.5,
          textTransform: "uppercase",
        }}
      >
        Switch Session
      </div>
      {entries.map((entry, i) => (
        <div
          key={entry.id}
          onClick={() => handleSelect(entry.id)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "8px 10px",
            borderRadius: 6,
            cursor: "pointer",
            background:
              i === selectedIndex ? "rgba(108, 99, 255, 0.2)" : "transparent",
            border:
              i === selectedIndex
                ? "1px solid rgba(108, 99, 255, 0.4)"
                : "1px solid transparent",
            transition: "all 0.1s ease",
          }}
        >
          <div
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: STATUS_COLORS[entry.status] || "#6c63ff",
              flexShrink: 0,
            }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: entry.isActive ? 700 : 500,
                color: "#e0e0e0",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {entry.projectName}
              {entry.isActive && (
                <span style={{ color: "#6c63ff", fontSize: 10, marginLeft: 6 }}>
                  current
                </span>
              )}
            </div>
          </div>
          <span
            style={{
              fontSize: 10,
              color: "#888",
              textTransform: "capitalize",
            }}
          >
            {entry.status}
          </span>
        </div>
      ))}

      <style>{`
        @keyframes slideDown {
          from { opacity: 0; transform: translateY(-6px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </div>
  );
};
