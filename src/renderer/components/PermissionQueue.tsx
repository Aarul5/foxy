import React, { useEffect, useState } from "react";
import { PermissionCard } from "./PermissionCard";

declare global {
  interface Window {
    notchy: any;
  }
}

export const PermissionQueue: React.FC = () => {
  const [queue, setQueue] = useState<any[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    // Load initial state
    window.notchy.getPermissions().then((data: any) => {
      setQueue(data.queue);
      setSelectedIndex(data.selectedIndex);
    });

    // Subscribe to changes
    const unsub = window.notchy.onPermissionChanged((newQueue: any[]) => {
      setQueue(newQueue);
    });

    return () => unsub();
  }, []);

  if (queue.length === 0) return null;

  const handleApprove = (id: string, output?: any) => {
    window.notchy.permissionAction(id, "approve", output);
  };

  const handleDeny = (id: string) => {
    window.notchy.permissionAction(id, "deny");
  };

  const handleDefer = (id: string) => {
    window.notchy.permissionAction(id, "defer");
  };

  return (
    <div
      style={{
        padding: "8px 12px",
        borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
        maxHeight: 300,
        overflowY: "auto",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 8,
        }}
      >
        <span
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: "#f59e0b",
            letterSpacing: 0.5,
          }}
        >
          PERMISSIONS ({queue.length})
        </span>
        <span style={{ fontSize: 10, color: "#666" }}>
          Ctrl+Enter: Allow | Ctrl+Esc: Deny
        </span>
      </div>
      {queue.map((perm, i) => (
        <PermissionCard
          key={perm.id}
          permission={perm}
          isSelected={i === selectedIndex}
          index={i}
          onApprove={handleApprove}
          onDeny={handleDeny}
          onDefer={handleDefer}
        />
      ))}
    </div>
  );
};
