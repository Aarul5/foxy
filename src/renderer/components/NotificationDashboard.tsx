import React, { useEffect, useState } from "react";

interface NotificationItem {
  id: string;
  type: string;
  priority: string;
  title: string;
  body: string;
  timestamp: number;
  read: boolean;
  color: string;
  sessionId?: string;
}

export const NotificationDashboard: React.FC<{ onClose: () => void }> = ({
  onClose,
}) => {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [filter, setFilter] = useState<"all" | "high" | "normal" | "low">(
    "all",
  );

  useEffect(() => {
    window.notchy
      .getNotifications()
      .then((data: NotificationItem[]) => setItems(data));

    const unsub = window.notchy.onNotificationChanged(
      (data: { items: NotificationItem[]; unreadCount: number }) => {
        setItems(data.items);
      },
    );

    return () => unsub();
  }, []);

  const filtered =
    filter === "all" ? items : items.filter((n) => n.priority === filter);

  return (
    <div
      style={{
        position: "absolute",
        top: 44,
        right: 0,
        width: 360,
        maxHeight: 500,
        background: "#1e1e2e",
        border: "1px solid rgba(255,255,255,0.1)",
        borderRadius: 10,
        boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
        zIndex: 100,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "10px 14px",
          borderBottom: "1px solid rgba(255,255,255,0.08)",
        }}
      >
        <span style={{ fontWeight: 600, fontSize: 13, color: "#e0e0e0" }}>
          Activity Feed
        </span>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            onClick={() => window.notchy.clearAllNotifications()}
            style={{
              background: "transparent",
              color: "#888",
              border: "none",
              fontSize: 11,
              cursor: "pointer",
            }}
          >
            Clear all
          </button>
          <button
            onClick={onClose}
            style={{
              background: "transparent",
              color: "#888",
              border: "none",
              fontSize: 14,
              cursor: "pointer",
              lineHeight: 1,
            }}
          >
            \u2715
          </button>
        </div>
      </div>

      {/* Filters */}
      <div style={{ display: "flex", gap: 4, padding: "6px 14px" }}>
        {(["all", "high", "normal", "low"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            style={{
              background: filter === f ? "rgba(108,99,255,0.2)" : "transparent",
              color: filter === f ? "#b0a8ff" : "#888",
              border:
                filter === f
                  ? "1px solid rgba(108,99,255,0.3)"
                  : "1px solid transparent",
              borderRadius: 10,
              padding: "2px 10px",
              fontSize: 11,
              cursor: "pointer",
              textTransform: "capitalize",
            }}
          >
            {f}
          </button>
        ))}
      </div>

      {/* Items */}
      <div style={{ flex: 1, overflowY: "auto", padding: "4px 10px 10px" }}>
        {filtered.length === 0 && (
          <div
            style={{
              textAlign: "center",
              color: "#666",
              fontSize: 12,
              padding: 20,
            }}
          >
            No notifications
          </div>
        )}
        {filtered.map((item) => (
          <div
            key={item.id}
            onClick={() => window.notchy.markNotificationRead(item.id)}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "8px 6px",
              borderBottom: "1px solid rgba(255,255,255,0.04)",
              opacity: item.read ? 0.5 : 1,
              cursor: "pointer",
            }}
          >
            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: "50%",
                background: item.color,
                flexShrink: 0,
                marginTop: 4,
              }}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: item.read ? 400 : 600,
                    color: "#e0e0e0",
                  }}
                >
                  {item.title}
                </span>
                <span
                  style={{
                    fontSize: 10,
                    color: "#666",
                    flexShrink: 0,
                    marginLeft: 8,
                  }}
                >
                  {formatTimeAgo(item.timestamp)}
                </span>
              </div>
              {item.body && (
                <div
                  style={{
                    fontSize: 11,
                    color: "#999",
                    marginTop: 1,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {item.body}
                </div>
              )}
            </div>
            {!item.read && (
              <div
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  background: "#6c63ff",
                  flexShrink: 0,
                  marginTop: 5,
                }}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

function formatTimeAgo(ts: number): string {
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 5) return "now";
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}
