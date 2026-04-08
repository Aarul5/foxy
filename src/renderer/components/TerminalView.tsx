import React, { useEffect, useRef, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';

interface Props {
  sessionId: string;
  generation: number;
}

export function TerminalView({ sessionId, generation }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const setupTerminal = useCallback(() => {
    if (!containerRef.current) return;

    // Cleanup previous terminal
    if (cleanupRef.current) {
      cleanupRef.current();
    }

    const terminal = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 13,
      fontFamily: "'Cascadia Code', 'Fira Code', 'JetBrains Mono', 'Consolas', monospace",
      lineHeight: 1.2,
      theme: {
        background: '#1a1a2e',
        foreground: '#e0e0e0',
        cursor: '#6c63ff',
        cursorAccent: '#1a1a2e',
        selectionBackground: '#6c63ff44',
        black: '#1a1a2e',
        red: '#ef4444',
        green: '#10b981',
        yellow: '#f59e0b',
        blue: '#3b82f6',
        magenta: '#8b5cf6',
        cyan: '#06b6d4',
        white: '#e0e0e0',
        brightBlack: '#6b7280',
        brightRed: '#f87171',
        brightGreen: '#34d399',
        brightYellow: '#fbbf24',
        brightBlue: '#60a5fa',
        brightMagenta: '#a78bfa',
        brightCyan: '#22d3ee',
        brightWhite: '#ffffff',
      },
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(new WebLinksAddon());

    terminal.open(containerRef.current);
    fitAddon.fit();

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    // Tell main process to create PTY
    window.notchy.createTerminal(sessionId);

    // Forward keystrokes to PTY
    terminal.onData((data: string) => {
      window.notchy.writeTerminal(sessionId, data);
    });

    // Receive PTY output
    const unsubData = window.notchy.onTerminalData((sid: string, data: string) => {
      if (sid === sessionId) {
        terminal.write(data);
      }
    });

    // Handle resize
    terminal.onResize(({ cols, rows }) => {
      window.notchy.resizeTerminal(sessionId, cols, rows);
    });

    // ResizeObserver for container
    const resizeObserver = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit errors during teardown
      }
    });
    resizeObserver.observe(containerRef.current);

    // Drag and drop files
    containerRef.current.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    containerRef.current.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer?.files) {
        for (const file of Array.from(e.dataTransfer.files)) {
          const escapedPath = file.path.replace(/ /g, '\\ ');
          window.notchy.writeTerminal(sessionId, escapedPath + ' ');
        }
      }
    });

    cleanupRef.current = () => {
      unsubData();
      resizeObserver.disconnect();
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [sessionId, generation]);

  useEffect(() => {
    setupTerminal();
    return () => {
      if (cleanupRef.current) {
        cleanupRef.current();
      }
    };
  }, [setupTerminal]);

  return (
    <div
      ref={containerRef}
      className="terminal-container"
      style={{ width: '100%', height: '100%' }}
    />
  );
}
