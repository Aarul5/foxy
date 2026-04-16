/**
 * Backward-compatibility shim.
 * Re-exports the Claude Code provider as `hookInstaller` for any code
 * that still references the old module path.
 *
 * New code should import from `./hooks/hook-manager` or individual providers.
 */
export { claudeCodeProvider as hookInstaller } from "./hooks/claude-code-provider";
