import React, { useState } from "react";

interface PermissionCardProps {
  permission: {
    id: string;
    toolName: string;
    inputPreview: string;
    toolInput: Record<string, any>;
    suggestions: Array<{ label?: string; type: string }>;
    timestamp: number;
  };
  isSelected: boolean;
  index: number;
  onApprove: (id: string, output?: any) => void;
  onDeny: (id: string) => void;
  onDefer: (id: string) => void;
}

const toolIcons: Record<string, string> = {
  Bash: "\u25B6",
  Edit: "\u270E",
  Write: "\u2710",
  Read: "\u{1F4C4}",
  Glob: "\u{1F50D}",
  Grep: "\u{1F50D}",
  Agent: "\u{1F916}",
  AskUserQuestion: "\u2753",
  ExitPlanMode: "\u{1F4CB}",
};

export const PermissionCard: React.FC<PermissionCardProps> = ({
  permission,
  isSelected,
  index,
  onApprove,
  onDeny,
  onDefer,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});

  const icon = toolIcons[permission.toolName] || "\u2699";
  const timeAgo = formatTimeAgo(permission.timestamp);

  const isAskQuestion = permission.toolName === "AskUserQuestion";
  const questions = isAskQuestion ? permission.toolInput.questions || [] : [];

  const handleApprove = () => {
    if (isAskQuestion && Object.keys(answers).length > 0) {
      onApprove(permission.id, { answers });
    } else {
      onApprove(permission.id);
    }
  };

  return (
    <div
      style={{
        background: isSelected
          ? "rgba(108, 99, 255, 0.15)"
          : "rgba(255, 255, 255, 0.05)",
        border: isSelected
          ? "1px solid rgba(108, 99, 255, 0.5)"
          : "1px solid rgba(255, 255, 255, 0.1)",
        borderRadius: 8,
        padding: "10px 12px",
        marginBottom: 6,
        cursor: "pointer",
        transition: "all 0.15s ease",
      }}
      onClick={() => setExpanded(!expanded)}
    >
      {/* Collapsed view */}
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 16, opacity: 0.8 }}>{icon}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: 13, color: "#e0e0e0" }}>
              {permission.toolName}
            </span>
            <span
              style={{ fontSize: 11, color: "#888", fontFamily: "monospace" }}
            >
              Ctrl+{index + 1}
            </span>
            <span style={{ fontSize: 11, color: "#666", marginLeft: "auto" }}>
              {timeAgo}
            </span>
          </div>
          <div
            style={{
              fontSize: 12,
              color: "#aaa",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: expanded ? "pre-wrap" : "nowrap",
              fontFamily: "monospace",
              marginTop: 2,
              maxHeight: expanded ? "none" : 20,
            }}
          >
            {expanded
              ? JSON.stringify(permission.toolInput, null, 2)
              : permission.inputPreview}
          </div>
        </div>
        <div
          style={{ display: "flex", gap: 4, flexShrink: 0 }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={handleApprove}
            style={{
              background: "#22c55e",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              padding: "4px 10px",
              fontSize: 11,
              fontWeight: 600,
              cursor: "pointer",
            }}
            title="Approve (Ctrl+Enter)"
          >
            Allow
          </button>
          <button
            onClick={() => onDeny(permission.id)}
            style={{
              background: "#ef4444",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              padding: "4px 10px",
              fontSize: 11,
              fontWeight: 600,
              cursor: "pointer",
            }}
            title="Deny (Ctrl+Esc)"
          >
            Deny
          </button>
          <button
            onClick={() => onDefer(permission.id)}
            style={{
              background: "transparent",
              color: "#888",
              border: "1px solid rgba(255,255,255,0.1)",
              borderRadius: 4,
              padding: "4px 8px",
              fontSize: 11,
              cursor: "pointer",
            }}
            title="Later (Ctrl+L)"
          >
            Later
          </button>
        </div>
      </div>

      {/* Expanded: AskUserQuestion options */}
      {expanded && isAskQuestion && questions.length > 0 && (
        <div
          style={{
            marginTop: 10,
            borderTop: "1px solid rgba(255,255,255,0.1)",
            paddingTop: 10,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {questions.map((q: any, qi: number) => (
            <div key={qi} style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 13, color: "#e0e0e0", marginBottom: 6 }}>
                {q.question}
              </div>
              {q.options?.map((opt: any, oi: number) => (
                <label
                  key={oi}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 0",
                    fontSize: 12,
                    color: "#ccc",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type={q.multiSelect ? "checkbox" : "radio"}
                    name={`q-${qi}`}
                    value={opt.label}
                    onChange={() =>
                      setAnswers({ ...answers, [q.question]: opt.label })
                    }
                    style={{ accentColor: "#6c63ff" }}
                  />
                  <span>{opt.label}</span>
                  {opt.description && (
                    <span style={{ color: "#888", fontSize: 11 }}>
                      — {opt.description}
                    </span>
                  )}
                </label>
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Expanded: Permission suggestions */}
      {expanded && permission.suggestions.length > 0 && (
        <div
          style={{ marginTop: 8, display: "flex", gap: 4, flexWrap: "wrap" }}
          onClick={(e) => e.stopPropagation()}
        >
          {permission.suggestions.map((s, i) => (
            <button
              key={i}
              onClick={() => onApprove(permission.id, { applySuggestion: s })}
              style={{
                background: "rgba(108, 99, 255, 0.2)",
                color: "#b0a8ff",
                border: "1px solid rgba(108, 99, 255, 0.3)",
                borderRadius: 12,
                padding: "3px 10px",
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              {s.label || `Always allow ${s.type}`}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

function formatTimeAgo(ts: number): string {
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 5) return "now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}
