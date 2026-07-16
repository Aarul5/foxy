const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  BoundPermissionEngine,
  buildVoiceToolRegistry,
} = loadTs("src/main/agent/voice/tools/index.ts");

const registry = buildVoiceToolRegistry();
const tool = registry.resolve("mcp__claude_ai_Slack__slack_send_message", "1");
const args = registry.validate(tool, { channel: "team", message: "hello" });
const preview = registry.preview(tool, args);
let now = 1_000;
let id = 0;
const engine = new BoundPermissionEngine({
  now: () => now,
  idFactory: () => `id-${++id}`,
  ttlMs: 1_000,
});
const ctx = {
  principalId: "owner",
  sessionId: "session-1",
  turnId: 7,
  generation: 3,
  profileRevision: "profile-1",
};

function create() { return engine.create(tool, args, preview, ctx); }
function rejects(fn, message) {
  let rejected = false;
  try { fn(); } catch { rejected = true; }
  ok(rejected, message);
}

const request = create();
ok(request.requestId !== request.singleUseNonce, "request id and nonce are independent");
ok(request.normalizedArgumentHash.length === 64, "argument hash is full SHA-256");
ok(request.humanPreviewHash.length === 64, "preview hash is full SHA-256");
eq(request.principalId, ctx.principalId, "principal bound");
eq(request.sessionId, ctx.sessionId, "session bound");
eq(request.turnId, ctx.turnId, "turn bound");
eq(request.toolVersion, "1", "tool version bound");
eq(request.expiresAtMs, 2_000, "expiry bound");

const authorization = engine.approve(request.requestId, ctx);
eq(authorization.requestId, request.requestId, "approval references exact request");
ok(authorization.authorizationNonce.length > 0, "single-use nonce issued");
rejects(() => engine.approve(request.requestId, ctx), "double yes rejected");
const consumed = engine.consume(authorization, tool, args, ctx);
eq(consumed.state, "consumed", "matching invocation consumes authority");
rejects(() => engine.consume(authorization, tool, args, ctx), "replay rejected");

function mismatch(overrides, message) {
  const r = create();
  rejects(() => engine.approve(r.requestId, { ...ctx, ...overrides }), message);
}
mismatch({ principalId: "attacker" }, "wrong principal rejected");
mismatch({ sessionId: "session-2" }, "wrong session rejected");
mismatch({ turnId: 8 }, "wrong turn rejected");
mismatch({ generation: 4 }, "wrong generation rejected");
mismatch({ profileRevision: "profile-2" }, "profile change rejected");

const mutationRequest = create();
const mutationAuth = engine.approve(mutationRequest.requestId, ctx);
rejects(
  () => engine.consume(mutationAuth, tool, { ...args, message: "changed" }, ctx),
  "argument mutation rejected",
);
eq(engine.get(mutationRequest.requestId).state, "invalidated", "mutation invalidates request");

const nonceRequest = create();
const nonceAuth = engine.approve(nonceRequest.requestId, ctx);
rejects(
  () => engine.consume({ ...nonceAuth, authorizationNonce: "forged" }, tool, args, ctx),
  "forged nonce rejected",
);

const toolRequest = create();
const toolAuth = engine.approve(toolRequest.requestId, ctx);
rejects(
  () => engine.consume(toolAuth, { ...tool, version: "2" }, args, ctx),
  "changed tool registration rejected",
);

const first = create();
const second = create();
eq(engine.get(first.requestId).state, "invalidated", "concurrent prompt invalidates older request");
eq(engine.getActive().requestId, second.requestId, "newest prompt is the only active request");
ok(engine.decline(second.requestId), "decline succeeds once");
ok(!engine.decline(second.requestId), "double decline rejected");

const expiry = create();
now = expiry.expiresAtMs + 1;
rejects(() => engine.approve(expiry.requestId, ctx), "expired approval rejected");
eq(engine.get(expiry.requestId).state, "expired", "expiry recorded fail-closed");

report("permission-binding");
