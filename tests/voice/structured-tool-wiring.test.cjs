const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const main = read("src/main/main.ts");
const brain = read("src/main/agent/voice/brain.ts");
const session = read("src/main/agent/voice/voice-session.ts");
const managed = read("src/main/agent/voice/orchestration/managed-voice-session.ts");
const server = read("src/main/http-server.ts");
const flags = read("src/shared/voice-orchestration.ts");

ok(main.includes("new AuthorizedToolRouter"), "main owns structured tool router");
ok(main.includes("buildVoiceToolRegistry()"), "main installs application registry");
ok(
  main.includes("setVoiceToolAuthorizationHandler"),
  "private hook route delegates to router",
);
ok(
  main.includes("parseCompatibilityProposal(raw)"),
  "CONFIRM compatibility is parsed as proposal data",
);
ok(
  main.includes("voiceToolRouter.invalidateActive(reason)"),
  "barge-in invalidates pending and running authorization",
);
ok(
  main.includes("flags.structuredTools === true"),
  "write policy is gated outside the model",
);
ok(
  main.includes("containing only tool, version, and arguments"),
  "model prompt requests a strict proposal instead of self-approval",
);
ok(
  !main.includes("allowWrites ? undefined :"),
  "main no longer removes write denials after unbound yes",
);
ok(
  /allowedTools:\s*authorization\s*\?\s*\[authorization\.toolName\]/m.test(brain),
  "authorized brain turn exposes one exact tool",
);
ok(
  brain.includes(": this.opts.readTools"),
  "normal brain turns expose only registered read tools",
);
ok(
  brain.includes("buildAuthorizedExecutionPrompt"),
  "authorized execution prompt is application-built",
);
ok(
  !brain.includes("allowWrites=true"),
  "legacy boolean write authority removed from brain",
);
ok(
  session.includes("!pending?.structured") &&
    session.includes("exact structured request"),
  "unstructured spoken yes fails closed",
);
ok(
  session.includes("Never retry an authorized write"),
  "authorized failures never trigger batch replay",
);
ok(
  managed.includes("hasPendingConfirmation?.()"),
  "confirmation resolves against proposal turn identity",
);
ok(
  server.includes('/agent/voice/tool-authorization'),
  "loopback authorization endpoint is dedicated",
);
ok(
  server.includes('token !== this.voiceToken'),
  "authorization endpoint requires per-launch token",
);
ok(
  server.includes('permissionDecision: decision.allow ? "allow" : "deny"'),
  "PreToolUse returns explicit allow or deny",
);
ok(
  flags.includes("structuredTools: false"),
  "structured-tool rollout defaults off",
);
ok(
  main.includes("VOICE_EXTERNAL_READ_TOOL_NAMES"),
  "known connector reads are explicitly allowlisted",
);

report("structured-tool-wiring");
