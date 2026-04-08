import React, { useState, useEffect } from 'react';
import { CheckpointInfo } from '../../shared/types';

interface Props {
  projectPath: string;
  projectName: string;
}

export function CheckpointBar({ projectPath, projectName }: Props) {
  const [status, setStatus] = useState<string | null>(null);
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [showList, setShowList] = useState(false);
  const [restoreConfirm, setRestoreConfirm] = useState<string | null>(null);

  useEffect(() => {
    const unsub = window.notchy.onCheckpointStatus(setStatus);
    return unsub;
  }, []);

  const handleCreate = async () => {
    if (!projectPath) return;
    setStatus('Creating checkpoint...');
    const result = await window.notchy.createCheckpoint(projectPath, projectName);
    if (result.success) {
      setStatus(`Checkpoint created at ${result.checkpoint.formattedDate}`);
      setTimeout(() => setStatus(null), 3000);
    } else {
      setStatus(`Error: ${result.error}`);
      setTimeout(() => setStatus(null), 5000);
    }
  };

  const handleLoadList = async () => {
    const list = await window.notchy.listCheckpoints(projectPath, projectName);
    setCheckpoints(list);
    setShowList(!showList);
  };

  const handleRestore = async (commitHash: string) => {
    setRestoreConfirm(null);
    setStatus('Restoring checkpoint...');
    const result = await window.notchy.restoreCheckpoint(commitHash, projectPath);
    if (result.success) {
      setStatus('Checkpoint restored');
      setTimeout(() => setStatus(null), 3000);
    } else {
      setStatus(`Restore failed: ${result.error}`);
      setTimeout(() => setStatus(null), 5000);
    }
  };

  if (!projectPath) return null;

  return (
    <div className="checkpoint-bar">
      {status && <span className="checkpoint-status">{status}</span>}

      <div className="checkpoint-actions">
        <button className="checkpoint-btn" onClick={handleCreate} title="Create checkpoint (Ctrl+S)">
          📸 Save
        </button>
        <button className="checkpoint-btn" onClick={handleLoadList}>
          📋 {showList ? 'Hide' : 'History'}
        </button>
      </div>

      {showList && checkpoints.length > 0 && (
        <div className="checkpoint-list">
          {checkpoints.map((cp) => (
            <div key={cp.id} className="checkpoint-item">
              <span className="checkpoint-date">{cp.formattedDate}</span>
              <span className="checkpoint-hash">{cp.commitHash.slice(0, 7)}</span>
              {restoreConfirm === cp.commitHash ? (
                <div className="checkpoint-confirm">
                  <span>Restore?</span>
                  <button onClick={() => handleRestore(cp.commitHash)}>Yes</button>
                  <button onClick={() => setRestoreConfirm(null)}>No</button>
                </div>
              ) : (
                <button
                  className="checkpoint-restore-btn"
                  onClick={() => setRestoreConfirm(cp.commitHash)}
                >
                  Restore
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {showList && checkpoints.length === 0 && (
        <div className="checkpoint-empty">No checkpoints yet</div>
      )}
    </div>
  );
}
