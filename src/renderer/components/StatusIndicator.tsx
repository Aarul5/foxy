import React from 'react';
import { TerminalStatus } from '../../shared/types';

interface Props {
  status: TerminalStatus;
  size?: number;
}

export function StatusIndicator({ status, size = 10 }: Props) {
  switch (status) {
    case TerminalStatus.Working:
      return (
        <span className="status-spinner" style={{ width: size, height: size }}>
          <svg viewBox="0 0 20 20" width={size} height={size}>
            <circle
              cx="10" cy="10" r="7"
              fill="none"
              stroke="#6c63ff"
              strokeWidth="2.5"
              strokeDasharray="30 14"
              strokeLinecap="round"
            >
              <animateTransform
                attributeName="transform"
                type="rotate"
                from="0 10 10"
                to="360 10 10"
                dur="0.8s"
                repeatCount="indefinite"
              />
            </circle>
          </svg>
        </span>
      );

    case TerminalStatus.WaitingForInput:
      return (
        <span
          className="status-dot status-waiting"
          style={{
            width: size,
            height: size,
            backgroundColor: '#f59e0b',
            borderRadius: '50%',
            display: 'inline-block',
            animation: 'pulse 1.5s ease-in-out infinite',
          }}
        />
      );

    case TerminalStatus.TaskCompleted:
      return (
        <span style={{ color: '#10b981', fontSize: size, lineHeight: 1 }}>
          ✓
        </span>
      );

    case TerminalStatus.Interrupted:
      return (
        <span style={{ color: '#ef4444', fontSize: size, lineHeight: 1 }}>
          ✕
        </span>
      );

    case TerminalStatus.Idle:
    default:
      return (
        <span
          className="status-dot status-idle"
          style={{
            width: size * 0.6,
            height: size * 0.6,
            backgroundColor: '#6b7280',
            borderRadius: '50%',
            display: 'inline-block',
          }}
        />
      );
  }
}
