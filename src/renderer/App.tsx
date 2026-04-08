import React, { useEffect, useState, useCallback } from 'react';
import { PanelContent } from './components/PanelContent';
import { TerminalSession, TerminalStatus, AppSettings } from '../shared/types';

declare global {
  interface Window {
    notchy: any;
  }
}

export default function App() {
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isPinned, setIsPinned] = useState(false);
  const [settings, setSettings] = useState<AppSettings | null>(null);

  useEffect(() => {
    // Load initial state
    window.notchy.getSessions().then((state: any) => {
      setSessions(state.sessions);
      setActiveSessionId(state.activeSessionId);
      setIsPinned(state.isPinned);
    });
    window.notchy.getSettings().then(setSettings);

    // Subscribe to state changes
    const unsubSession = window.notchy.onSessionStateChanged((state: any) => {
      setSessions(state.sessions);
      setActiveSessionId(state.activeSessionId);
    });
    const unsubSettings = window.notchy.onSettingsChanged(setSettings);

    return () => {
      unsubSession();
      unsubSettings();
    };
  }, []);

  const handleAddSession = useCallback(async () => {
    await window.notchy.addSession();
  }, []);

  const handleRemoveSession = useCallback((id: string) => {
    window.notchy.removeSession(id);
  }, []);

  const handleSetActive = useCallback((id: string) => {
    window.notchy.setActiveSession(id);
  }, []);

  const handleTogglePin = useCallback(() => {
    window.notchy.togglePin();
    setIsPinned((p) => !p);
  }, []);

  const handleToggleExpand = useCallback(() => {
    window.notchy.toggleExpand();
  }, []);

  const activeSession = sessions.find((s) => s.id === activeSessionId);

  return (
    <PanelContent
      sessions={sessions}
      activeSession={activeSession || null}
      activeSessionId={activeSessionId}
      isPinned={isPinned}
      onAddSession={handleAddSession}
      onRemoveSession={handleRemoveSession}
      onSetActive={handleSetActive}
      onTogglePin={handleTogglePin}
      onToggleExpand={handleToggleExpand}
    />
  );
}
