import { execFileSync } from "child_process";

// How to spawn the claude CLI. shell:true (cmd.exe) MANGLES argv — it splits
// unquoted spaced args and TRUNCATES the whole command line at the first
// newline (live-reproduced: the voice system prompt arrived as one word "You"
// and the rules were dropped). A native .exe spawns with shell:false, where
// Node quotes argv correctly and everything passes verbatim. Only a .cmd/.bat
// shim still needs the shell (spawn EINVALs on those since the Node 20 CVE fix).

export interface ClaudeExec {
  command: string;
  shell: boolean;
}

/** Pure: does this resolved binary path require a shell to spawn? */
export function needsShell(resolvedPath: string): boolean {
  const p = resolvedPath.trim().toLowerCase();
  return p.endsWith(".cmd") || p.endsWith(".bat");
}

/** Resolve the claude binary once at startup. Falls back to the legacy
 *  shell-based "claude" if resolution fails (old behavior, degraded). */
export function resolveClaudeExec(): ClaudeExec {
  try {
    const out = execFileSync(
      process.platform === "win32" ? "where" : "which",
      ["claude"],
      {
        encoding: "utf-8",
        windowsHide: true,
      },
    );
    const first = out.split(/\r?\n/).find((l) => l.trim());
    if (first) {
      const cmd = first.trim();
      return { command: cmd, shell: needsShell(cmd) };
    }
  } catch {
    /* fall through */
  }
  return { command: "claude", shell: process.platform === "win32" };
}
