import { exec } from "child_process";
import { sessionStore } from "./session-store";
import { panelWindow } from "./panel-window";

class TerminalFocus {
  // PID tracking from hook events
  private sessionPids = new Map<
    string,
    { terminalPid?: number; shellPid?: number }
  >();

  updatePids(sessionId: string, terminalPid?: number, shellPid?: number): void {
    this.sessionPids.set(sessionId, { terminalPid, shellPid });
  }

  async focusTerminal(sessionId: string): Promise<boolean> {
    // First check if this is a Notchy-managed terminal
    const session = sessionStore.getSessions().find((s) => s.id === sessionId);
    if (session?.hasStarted) {
      // It's a Notchy terminal — just show the panel and switch tab
      panelWindow.show();
      sessionStore.setActive(sessionId);
      return true;
    }

    // Otherwise, try to find and activate the external terminal window
    const pids = this.sessionPids.get(sessionId);
    if (!pids?.terminalPid && !pids?.shellPid) {
      return false;
    }

    const targetPid = pids.shellPid || pids.terminalPid;
    if (!targetPid) return false;

    return this.activateWindowByPid(targetPid);
  }

  private activateWindowByPid(pid: number): Promise<boolean> {
    return new Promise((resolve) => {
      // Walk up the process tree to find a window-owning process
      const script = `
        $targetPid = ${pid}
        $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
        if (-not $proc) {
          # Try parent processes
          $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$targetPid" -ErrorAction SilentlyContinue
          if ($cim) { $proc = Get-Process -Id $cim.ParentProcessId -ErrorAction SilentlyContinue }
        }
        if ($proc -and $proc.MainWindowHandle -ne 0) {
          Add-Type @"
            using System;
            using System.Runtime.InteropServices;
            public class Win32 {
              [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
              [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
            }
"@
          [Win32]::ShowWindow($proc.MainWindowHandle, 9)  # SW_RESTORE
          [Win32]::SetForegroundWindow($proc.MainWindowHandle)
          Write-Output "OK"
        } else {
          Write-Output "NOTFOUND"
        }
      `;

      exec(
        `powershell -ExecutionPolicy Bypass -Command "${script.replace(/"/g, '\\"')}"`,
        (err, stdout) => {
          if (err) {
            console.error("[TerminalFocus] Failed:", err);
            resolve(false);
            return;
          }
          resolve(stdout.trim() === "OK");
        },
      );
    });
  }
}

export const terminalFocus = new TerminalFocus();
