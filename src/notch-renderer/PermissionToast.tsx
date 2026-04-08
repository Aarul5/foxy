import React, { useEffect, useState } from "react";

interface PendingPermission {
  id: string;
  toolName: string;
  inputPreview: string;
}

export const PermissionToast: React.FC = () => {
  const [permissions, setPermissions] = useState<PendingPermission[]>([]);

  useEffect(() => {
    window.notchy.getPermissions().then((data: any) => {
      setPermissions(data.queue || []);
    });

    const unsub = window.notchy.onPermissionChanged(
      (queue: PendingPermission[]) => {
        setPermissions(queue);
      },
    );

    return () => unsub();
  }, []);

  if (permissions.length === 0) return null;

  const top = permissions[0];

  return (
    <div
      style={{
        background: "rgba(30, 30, 46, 0.95)",
        border: "1px solid rgba(245, 158, 11, 0.4)",
        borderRadius: 10,
        padding: "8px 12px",
        maxWidth: 320,
        backdropFilter: "blur(10px)",
        animation: "slideDown 0.2s ease-out",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: "#f59e0b",
            animation: "pulse 1.5s ease-in-out infinite",
          }}
        />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: "#f59e0b" }}>
            {top.toolName}
            {permissions.length > 1 && (
              <span style={{ color: "#888", fontWeight: 400 }}>
                {" "}
                +{permissions.length - 1} more
              </span>
            )}
          </div>
          <div
            style={{
              fontSize: 10,
              color: "#999",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontFamily: "monospace",
            }}
          >
            {top.inputPreview}
          </div>
        </div>
        <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
          <button
            onClick={() => window.notchy.permissionAction(top.id, "approve")}
            style={{
              background: "#22c55e",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              padding: "3px 8px",
              fontSize: 10,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            \u2713
          </button>
          <button
            onClick={() => window.notchy.permissionAction(top.id, "deny")}
            style={{
              background: "#ef4444",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              padding: "3px 8px",
              fontSize: 10,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            \u2717
          </button>
        </div>
      </div>

      <style>{`
        @keyframes slideDown {
          from { opacity: 0; transform: translateY(-8px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.4; }
        }
      `}</style>
    </div>
  );
};
