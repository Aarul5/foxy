import React, { useState } from 'react';
import { TerminalSession } from '../../shared/types';
import { StatusIndicator } from './StatusIndicator';

interface Props {
  sessions: TerminalSession[];
  activeSessionId: string | null;
  onSetActive: (id: string) => void;
  onRemoveSession: (id: string) => void;
  onAddSession: () => void;
}

export function SessionTabBar({ sessions, activeSessionId, onSetActive, onRemoveSession, onAddSession }: Props) {
  const [contextMenuId, setContextMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const handleContextMenu = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    setContextMenuId(contextMenuId === id ? null : id);
  };

  const handleMiddleClick = (e: React.MouseEvent, id: string) => {
    if (e.button === 1) {
      e.preventDefault();
      onRemoveSession(id);
    }
  };

  const handleRename = (id: string, currentName: string) => {
    setRenamingId(id);
    setRenameValue(currentName);
    setContextMenuId(null);
  };

  const confirmRename = (id: string) => {
    if (renameValue.trim()) {
      // Send rename via IPC — for now just update session name
      window.notchy.setActiveSession(id);
    }
    setRenamingId(null);
  };

  return (
    <div className="tab-bar">
      <div className="tab-list">
        {sessions.map((session) => (
          <div
            key={session.id}
            className={`tab ${session.id === activeSessionId ? 'tab-active' : ''}`}
            onClick={() => onSetActive(session.id)}
            onMouseDown={(e) => handleMiddleClick(e, session.id)}
            onContextMenu={(e) => handleContextMenu(e, session.id)}
            title={session.projectPath || session.projectName}
          >
            <StatusIndicator status={session.status} size={8} />
            {renamingId === session.id ? (
              <input
                className="tab-rename-input"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onBlur={() => confirmRename(session.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') confirmRename(session.id);
                  if (e.key === 'Escape') setRenamingId(null);
                }}
                autoFocus
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <span className="tab-name">{session.projectName}</span>
            )}

            {/* Context menu */}
            {contextMenuId === session.id && (
              <div className="tab-context-menu" onClick={(e) => e.stopPropagation()}>
                <div
                  className="context-menu-item"
                  onClick={() => handleRename(session.id, session.projectName)}
                >
                  Rename
                </div>
                <div
                  className="context-menu-item context-menu-danger"
                  onClick={() => {
                    onRemoveSession(session.id);
                    setContextMenuId(null);
                  }}
                >
                  Close
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <button className="tab-add-btn" onClick={onAddSession} title="New Session">
        +
      </button>
    </div>
  );
}
