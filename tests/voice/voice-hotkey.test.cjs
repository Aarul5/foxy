const { loadTs, eq, report } = require("./esbuild-load.cjs");
const {
  DEFAULT_VOICE_HOTKEY,
  migrateVoiceHotkey,
  displayVoiceHotkey,
} = loadTs("src/shared/voice-hotkey.ts");

eq(DEFAULT_VOICE_HOTKEY, "Alt+F", "new stored default maps to Ctrl+Alt+F");
eq(migrateVoiceHotkey("Shift+V"), "Alt+F", "legacy Markdown-conflicting default migrates");
eq(migrateVoiceHotkey(undefined), "Alt+F", "missing setting receives the new default");
eq(migrateVoiceHotkey("Shift+F10"), "Shift+F10", "owner customization is preserved");
eq(migrateVoiceHotkey("  Alt+X  "), "Alt+X", "custom value is normalized");
eq(displayVoiceHotkey("Alt+F"), "Ctrl+Alt+F", "settings shows the registered accelerator");

report("voice-hotkey");
