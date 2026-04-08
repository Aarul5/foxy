import React, { useEffect, useState } from "react";

interface NotificationBellProps {
  onClick: () => void;
}

export const NotificationBell: React.FC<NotificationBellProps> = ({
  onClick,
}) => {
  const [unreadCount, setUnreadCount] = useState(0);

  useEffect(() => {
    window.notchy
      .getUnreadCount()
      .then((count: number) => setUnreadCount(count));

    const unsub = window.notchy.onNotificationChanged(
      (data: { items: any[]; unreadCount: number }) => {
        setUnreadCount(data.unreadCount);
      },
    );

    return () => unsub();
  }, []);

  return (
    <button
      onClick={onClick}
      style={{
        position: "relative",
        background: "transparent",
        border: "none",
        color: "#ccc",
        fontSize: 16,
        cursor: "pointer",
        padding: "4px 6px",
        borderRadius: 4,
        lineHeight: 1,
      }}
      title="Notifications"
    >
      {"\u{1F514}"}
      {unreadCount > 0 && (
        <span
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            background: "#ef4444",
            color: "#fff",
            fontSize: 9,
            fontWeight: 700,
            borderRadius: "50%",
            width: 16,
            height: 16,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            lineHeight: 1,
          }}
        >
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      )}
    </button>
  );
};
