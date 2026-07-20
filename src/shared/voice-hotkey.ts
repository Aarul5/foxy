export const DEFAULT_VOICE_HOTKEY = "Alt+F";
export const LEGACY_MARKDOWN_CONFLICT_VOICE_HOTKEY = "Shift+V";

/** Preserve owner customizations while moving the old Markdown-conflicting default. */
export function migrateVoiceHotkey(value: unknown): string {
  if (
    value === undefined ||
    value === null ||
    value === LEGACY_MARKDOWN_CONFLICT_VOICE_HOTKEY
  ) {
    return DEFAULT_VOICE_HOTKEY;
  }
  return typeof value === "string" && value.trim()
    ? value.trim()
    : DEFAULT_VOICE_HOTKEY;
}

export function displayVoiceHotkey(value: string): string {
  return value === "F12" ? value : `Ctrl+${value}`;
}
