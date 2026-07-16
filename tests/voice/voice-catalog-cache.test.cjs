const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceCatalogCache } = loadTs("src/main/agent/voice/providers/tts/voice-catalog-cache.ts");

let now = 100;
const cache = new VoiceCatalogCache(50, () => now);
cache.set("cloud", 2, [{ id: "coral", locale: "en-US" }, { id: "marin", locale: "en-US" }]);
eq(cache.get("cloud", 2).map((voice) => voice.id), ["coral", "marin"], "catalog is cached by provider and revision");
eq(cache.resolveVoice("cloud", 2, "marin", "coral"), { voiceId: "marin", changed: false }, "saved live voice is preserved");
eq(cache.resolveVoice("cloud", 2, "removed", "coral"), { voiceId: "coral", changed: true }, "removed voice selects declared default and marks change");
eq(cache.get("cloud", 3), null, "configuration revision invalidates stale catalog");
cache.set("cloud", 3, [{ id: "coral", locale: "en-US" }]);
now = 151;
eq(cache.get("cloud", 3), null, "TTL expiry invalidates catalog metadata");
cache.set("cloud", 4, [{ id: "coral", locale: "en-US" }]);
cache.invalidate("cloud");
eq(cache.get("cloud", 4), null, "explicit invalidation clears provider catalog");
ok(!JSON.stringify(cache).includes("credential"), "catalog cache contains no credentials");
report("voice-catalog-cache");
