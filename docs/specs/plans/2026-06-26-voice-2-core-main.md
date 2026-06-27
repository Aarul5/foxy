# Voice Agent — Plan 2: Voice core (main process)

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** The main-process voice engine — a spoken utterance (text) is routed to either an instant in-app action (answer an active alert / control word) or a `claude -p` conversational turn (with the Foxy MCP + the user's connectors), and the reply is emitted for TTS. Multi-turn context persists via session resume. Drivable by typed text before any audio exists (Plan 3).
**Architecture:** Pure `router` + `intents` decide each utterance. A `VoiceSession` (registered as a third `InteractionBroker` channel) tracks the active spoken question + the `claude` session id and orchestrates: control verbs → `permissionManager` verbs; broker option → `broker.resolve`; else → `VoiceBrain` (`claude -p --resume --mcp-config`). Speaking is an IPC emit (`VOICE_SPEAK`) the Plan 3 renderer will voice. Off by default.
**Tech Stack:** Existing `claude` CLI spawn, `InteractionBroker`, `permissionManager`, `settings-manager`. NO new npm deps. Reuses Plan 1's `buildVoiceMcpConfig` + `globalThis.__foxyVoiceToken` + the `dist/voice-mcp/server.cjs` artifact, and meeting-prep's `PREP_READ_TOOLS`.
**Status:** Tasks 1–7 complete + cross-task review fixes applied & verified (pure paths harness-verified, wiring build-verified, barge-in/error paths harness-verified). Live `claude -p` e2e (needs Foxy running + claude CLI) pending user.

Series: Plan 1 (done) → Plan 2 (this) → Plan 3 (renderer audio). Spec: [../2026-06-26-voice-agent-design.md](../2026-06-26-voice-agent-design.md).

Carry-forwards from Plan 1: voice token at `globalThis.__foxyVoiceToken`; mcp-config via `buildVoiceMcpConfig(port, token, serverJsPath)`; from built main (`dist/main/main/main.js`) the server path is `path.join(__dirname, "..", "..", "voice-mcp", "server.cjs")` (TWO hops: dist/main/main → dist/main → dist → dist/voice-mcp; the earlier 3-hop note was wrong and was corrected in the cross-task review); HTTP port via `hookHttpServer.getPort()`. The Foxy MCP tool names are `mcp__foxy__meetings_today|meetings_upcoming|meeting_prep_latest|pending_items`.

---

## File structure

| File                                    | Create/Modify | Responsibility                                                                                                               |
| --------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/ipc-channels.ts`            | Modify        | add the `VOICE_*` channel constants                                                                                          |
| `src/shared/types.ts`                   | Modify        | add `voiceEnabled` + `voiceHotkey` to `AppSettings` + `DEFAULT_SETTINGS`                                                     |
| `src/main/agent/voice/intents.ts`       | Create        | pure: `matchStop`, `matchPermissionVerb`, `matchOption`                                                                      |
| `src/main/agent/voice/router.ts`        | Create        | pure: `routeUtterance(text, ctx) → RouterDecision`                                                                           |
| `src/main/agent/voice/brain.ts`         | Create        | pure `buildVoiceArgs` + `VoiceBrain.ask()` (claude -p spawn, session+mcp)                                                    |
| `src/main/agent/voice/voice-session.ts` | Create        | `VoiceSession implements InteractionChannel` + `handleUtterance` (injected deps)                                             |
| `src/main/agent/voice/index.ts`         | Modify/Create | barrel exports                                                                                                               |
| `src/main/main.ts`                      | Modify        | construct brain+session, register channel behind `voiceEnabled`, IPC handlers, mic-permission handler, write mcp-config file |

---

## Task 1 — VOICE_* IPC channels + settings + mic permission

**Files:** Modify `src/shared/ipc-channels.ts`, `src/shared/types.ts`, `src/main/main.ts`. (Declarative/config + a one-liner handler — build-verified.)

- [ ] In `src/shared/ipc-channels.ts`, in the `IPC` object add (near the `INTERACTION_*` block):
  ```ts
  // ─── Voice (push-to-talk assistant) ───────────────────────────────────────
  VOICE_SET_ENABLED: "voice:set-enabled", // renderer → main (toggle the feature)
  VOICE_TOGGLE: "voice:toggle", // renderer → main (start/stop a capture turn)
  VOICE_STATE: "voice:state", // main → renderer (idle/listening/thinking/speaking)
  VOICE_UTTERANCE: "voice:utterance", // renderer → main (final transcript text)
  VOICE_SPEAK: "voice:speak", // main → renderer (text for TTS)
  VOICE_STOP_SPEAKING: "voice:stop-speaking", // main → renderer (barge-in cancel)
  ```
- [ ] In `src/shared/types.ts`: find the `AppSettings` interface and the `DEFAULT_SETTINGS` const, and the existing `globalHotkey` field. Confirm with `grep -nE "globalHotkey|interface AppSettings|DEFAULT_SETTINGS" src/shared/types.ts`. Add, mirroring `globalHotkey`:
  - to `AppSettings`: `voiceEnabled: boolean;` and `voiceHotkey: string;`
  - to `DEFAULT_SETTINGS`: `voiceEnabled: false,` and `voiceHotkey: "Shift+V",`
- [ ] In `src/main/main.ts`, inside `app.whenReady().then(...)` after the window is created, grant mic permission (renderer `getUserMedia` is denied by default in Electron). Add:
  ```ts
  // Allow the renderer to capture the microphone (push-to-talk). Scope to media
  // only; everything else stays denied.
  const { session } = require("electron");
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === "media");
  });
  ```
  (If a `setPermissionRequestHandler` already exists, MERGE the `media` grant into it rather than overwriting — `grep -n "setPermissionRequestHandler" src/main/main.ts` first.)
- [ ] `npm run build` → exit 0 (whole build, incl. renderers + voice-mcp).
- [ ] Commit `feat(voice): VOICE_* IPC channels + settings + mic permission`.

---

## Task 2 — Pure intent matchers (`intents.ts`)

**Files:** Create `src/main/agent/voice/intents.ts`; Test `verify-voice-intents.cjs`.

- [ ] RED — `verify-voice-intents.cjs` (Node, against `dist`):
  ```js
  const {
    matchStop,
    matchPermissionVerb,
    matchOption,
  } = require("./dist/main/main/agent/voice/intents.js");
  let pass = true;
  const ck = (n, c) => {
    console.log((c ? "PASS" : "FAIL") + " — " + n);
    if (!c) pass = false;
  };
  ck("stop: 'stop'", matchStop("stop") === true);
  ck("stop: 'never mind'", matchStop("never mind") === true);
  ck("stop: negative", matchStop("what's next") === false);
  ck("perm approve", matchPermissionVerb("yes approve it") === "approve");
  ck("perm deny", matchPermissionVerb("no, deny") === "deny");
  ck("perm defer", matchPermissionVerb("later") === "defer");
  ck("perm none", matchPermissionVerb("tell me about it") === null);
  const opts = [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ];
  ck("option yes→affirmative", matchOption("yeah do it", opts) === "yes");
  ck("option no→negative", matchOption("nope", opts) === "no");
  const close = [{ id: "close", label: "Close" }];
  ck("option close by label", matchOption("close it", close) === "close");
  ck("option no-match", matchOption("banana", opts) === null);
  process.exit(pass ? 0 : 1);
  ```
- [ ] Run → fails.
- [ ] GREEN — `src/main/agent/voice/intents.ts`:
  ```ts
  // Pure utterance → intent matchers. Keyword-based (case-insensitive), tuned
  // for short spoken commands. No I/O.
  export interface Option {
    id: string;
    label: string;
  }

  const norm = (t: string) =>
    ` ${t
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()} `;
  const has = (t: string, words: string[]) =>
    words.some((w) => t.includes(` ${w} `));

  /** Barge-in / abort. */
  export function matchStop(text: string): boolean {
    const t = norm(text);
    return (
      has(t, ["stop", "cancel", "nevermind"]) || t.includes(" never mind ")
    );
  }

  /** Map an utterance to a permission-bubble verb, or null. */
  export function matchPermissionVerb(
    text: string,
  ): "approve" | "deny" | "defer" | null {
    const t = norm(text);
    if (has(t, ["deny", "reject", "no", "nope", "don't", "dont"]))
      return "deny";
    if (has(t, ["defer", "later", "skip", "snooze"])) return "defer";
    if (
      has(t, [
        "approve",
        "allow",
        "yes",
        "yeah",
        "yep",
        "ok",
        "okay",
        "sure",
        "go",
      ])
    )
      return "approve";
    return null;
  }

  const AFFIRM = [
    "yes",
    "yeah",
    "yep",
    "ok",
    "okay",
    "sure",
    "do",
    "go",
    "confirm",
  ];
  const NEGATE = ["no", "nope", "cancel", "close", "dismiss", "don't", "dont"];

  /** Map an utterance to one of an active request's option ids, or null. */
  export function matchOption(text: string, options: Option[]): string | null {
    const t = norm(text);
    // 1) direct label / id word match
    for (const o of options) {
      if (
        t.includes(` ${o.label.toLowerCase()} `) ||
        t.includes(` ${o.id.toLowerCase()} `)
      )
        return o.id;
    }
    // 2) affirmative → a yes/approve/ok-ish option; negative → no/close/cancel-ish
    const find = (ids: string[]) =>
      options.find(
        (o) =>
          ids.includes(o.id.toLowerCase()) ||
          ids.some((w) => o.label.toLowerCase() === w),
      )?.id ?? null;
    if (has(t, AFFIRM))
      return (
        find(["yes", "approve", "ok", "confirm", "open"]) ??
        options[0]?.id ??
        null
      );
    if (has(t, NEGATE))
      return find(["no", "close", "cancel", "deny", "dismiss"]) ?? null;
    return null;
  }
  ```
- [ ] `npm run build:main`, run harness → all PASS. `rm verify-voice-intents.cjs`.
- [ ] Commit `feat(voice): pure intent matchers`.

---

## Task 3 — Pure router (`router.ts`)

**Files:** Create `src/main/agent/voice/router.ts`; Test `verify-voice-router.cjs`.

- [ ] RED — `verify-voice-router.cjs`:
  ```js
  const { routeUtterance } = require("./dist/main/main/agent/voice/router.js");
  let pass = true;
  const ck = (n, c) => {
    console.log((c ? "PASS" : "FAIL") + " — " + n);
    if (!c) pass = false;
  };
  const noCtx = { hasPendingPermission: false, activeRequest: null };
  ck(
    "stop wins everywhere",
    routeUtterance("stop", { hasPendingPermission: true, activeRequest: null })
      .kind === "stop",
  );
  ck(
    "permission verb when pending",
    JSON.stringify(
      routeUtterance("approve", {
        hasPendingPermission: true,
        activeRequest: null,
      }),
    ) === JSON.stringify({ kind: "control", verb: "approve" }),
  );
  const ar = {
    id: "r1",
    options: [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ],
  };
  const d = routeUtterance("yes please", {
    hasPendingPermission: false,
    activeRequest: ar,
  });
  ck(
    "resolve active request",
    d.kind === "resolve" && d.id === "r1" && d.choiceId === "yes",
  );
  ck(
    "converse fallback",
    routeUtterance("do I have meetings today", noCtx).kind === "converse",
  );
  ck(
    "converse when pending but not a verb",
    routeUtterance("what is it about", {
      hasPendingPermission: true,
      activeRequest: null,
    }).kind === "converse",
  );
  process.exit(pass ? 0 : 1);
  ```
- [ ] Run → fails.
- [ ] GREEN — `src/main/agent/voice/router.ts`:
  ```ts
  import {
    matchStop,
    matchPermissionVerb,
    matchOption,
    Option,
  } from "./intents";

  export interface RouterCtx {
    hasPendingPermission: boolean;
    activeRequest: { id: string; options?: Option[] } | null;
  }
  export type RouterDecision =
    | { kind: "stop" }
    | { kind: "control"; verb: "approve" | "deny" | "defer" }
    | { kind: "resolve"; id: string; choiceId: string }
    | { kind: "converse" };

  /** Decide what to do with a spoken utterance. Pure. Precedence: stop →
   *  pending-permission verb → active-request option → converse. */
  export function routeUtterance(text: string, ctx: RouterCtx): RouterDecision {
    if (matchStop(text)) return { kind: "stop" };
    if (ctx.hasPendingPermission) {
      const verb = matchPermissionVerb(text);
      if (verb) return { kind: "control", verb };
    }
    if (ctx.activeRequest?.options?.length) {
      const choiceId = matchOption(text, ctx.activeRequest.options);
      if (choiceId)
        return { kind: "resolve", id: ctx.activeRequest.id, choiceId };
    }
    return { kind: "converse" };
  }
  ```
- [ ] `npm run build:main`, run harness → all PASS. `rm verify-voice-router.cjs`.
- [ ] Commit `feat(voice): pure utterance router`.

---

## Task 4 — Pure `claude -p` arg builder (`buildVoiceArgs`)

**Files:** Create `src/main/agent/voice/brain.ts` (arg-builder portion); Test `verify-voice-args.cjs`.

- [ ] RED — `verify-voice-args.cjs`:
  ```js
  const { buildVoiceArgs } = require("./dist/main/main/agent/voice/brain.js");
  let pass = true;
  const ck = (n, c) => {
    console.log((c ? "PASS" : "FAIL") + " — " + n);
    if (!c) pass = false;
  };
  const base = {
    tools: ["mcp__foxy__meetings_today", "mcp__x__read"],
    mcpConfigPath: "C:/cfg.json",
    system: "be brief",
  };
  const a = buildVoiceArgs(base);
  const has = (f, v) => {
    const i = a.indexOf(f);
    return i >= 0 && (v === undefined || a[i + 1] === v);
  };
  ck("print mode + json", a[0] === "-p" && has("--output-format", "json"));
  ck("bypass permissions", has("--permission-mode", "bypassPermissions"));
  ck(
    "tools comma-joined",
    has("--tools", "mcp__foxy__meetings_today,mcp__x__read"),
  );
  ck("mcp-config path", has("--mcp-config", "C:/cfg.json"));
  ck("system prompt", has("--append-system-prompt", "be brief"));
  ck("no --resume on first turn", !a.includes("--resume"));
  const b = buildVoiceArgs({ ...base, sessionId: "sess-123", model: "sonnet" });
  ck(
    "resume when sessionId",
    has.call(null, "--resume") ||
      (b.indexOf("--resume") >= 0 &&
        b[b.indexOf("--resume") + 1] === "sess-123"),
  );
  ck(
    "model when set",
    b.indexOf("--model") >= 0 && b[b.indexOf("--model") + 1] === "sonnet",
  );
  process.exit(pass ? 0 : 1);
  ```
- [ ] Run → fails.
- [ ] GREEN — in `src/main/agent/voice/brain.ts` (this task creates the file with the arg-builder; Task 5 adds the class):
  ```ts
  import { spawn } from "child_process";

  export interface VoiceArgsOpts {
    tools: string[];
    mcpConfigPath: string;
    system: string;
    sessionId?: string;
    model?: string;
    maxTurns?: number;
  }

  /** Build the argv for one conversational voice turn. Pure. */
  export function buildVoiceArgs(o: VoiceArgsOpts): string[] {
    const args = [
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "bypassPermissions",
    ];
    if (o.model) args.push("--model", o.model);
    if (o.maxTurns) args.push("--max-turns", String(o.maxTurns));
    if (o.tools.length) args.push("--tools", o.tools.join(","));
    args.push("--mcp-config", o.mcpConfigPath);
    if (o.sessionId) args.push("--resume", o.sessionId);
    args.push("--append-system-prompt", o.system);
    return args;
  }
  ```
- [ ] `npm run build:main`, run harness → all PASS. `rm verify-voice-args.cjs`.
- [ ] Commit `feat(voice): pure claude -p voice arg builder`.

---

## Task 5 — `VoiceBrain` (spawn + parse session) in `brain.ts`

**Files:** Modify `src/main/agent/voice/brain.ts`. (CLI-coupled — build-verified; live-tested in Task 8.)

- [ ] Append to `brain.ts`:
  ```ts
  export interface VoiceReply {
    text: string;
    sessionId?: string;
    costUsd?: number;
  }
  export interface VoiceBrainOpts {
    command?: string; // default "claude"
    cwd: string; // STABLE per launch — --resume is dir-scoped
    timeoutMs?: number; // default 60_000
    model?: string;
    tools: string[];
    mcpConfigPath: string;
    system: string;
    maxTurns?: number;
  }

  /** One conversational turn on the subscription CLI, with session continuity. */
  export class VoiceBrain {
    constructor(private readonly opts: VoiceBrainOpts) {}

    ask(prompt: string, sessionId?: string): Promise<VoiceReply> {
      const command = this.opts.command ?? "claude";
      const args = buildVoiceArgs({
        tools: this.opts.tools,
        mcpConfigPath: this.opts.mcpConfigPath,
        system: this.opts.system,
        model: this.opts.model,
        maxTurns: this.opts.maxTurns,
        sessionId,
      });
      return new Promise<VoiceReply>((resolve, reject) => {
        const child = spawn(command, args, {
          cwd: this.opts.cwd,
          shell: process.platform === "win32",
          windowsHide: true,
        });
        let stdout = "",
          stderr = "";
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`voice claude timed out`));
        }, this.opts.timeoutMs ?? 60_000);
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(
              new Error(
                `voice claude exited ${code}: ${stderr.trim() || stdout.trim()}`,
              ),
            );
            return;
          }
          try {
            const env = JSON.parse(stdout) as {
              result?: string;
              session_id?: string;
              total_cost_usd?: number;
            };
            resolve({
              text: env.result ?? stdout,
              sessionId: env.session_id,
              costUsd: env.total_cost_usd,
            });
          } catch {
            resolve({ text: stdout });
          }
        });
        child.stdin.write(prompt);
        child.stdin.end();
      });
    }
  }
  ```
- [ ] `npm run build:main` → exit 0 (type-checks the spawn/parse).
- [ ] Commit `feat(voice): VoiceBrain — claude -p turn with session + mcp-config`.

---

## Task 6 — `VoiceSession` channel + orchestration

**Files:** Create `src/main/agent/voice/voice-session.ts`; Modify `src/main/agent/voice/index.ts`; Test `verify-voice-session.cjs`.

- [ ] RED — `verify-voice-session.cjs` (inject fakes; assert each route path drives the right dep + the spoken text):
  ```js
  const {
    VoiceSession,
  } = require("./dist/main/main/agent/voice/voice-session.js");
  (async () => {
    let pass = true;
    const ck = (n, c) => {
      console.log((c ? "PASS" : "FAIL") + " — " + n);
      if (!c) pass = false;
    };
    const log = [];
    let pending = false;
    const deps = {
      speak: (t) => log.push("speak:" + t),
      stopSpeaking: () => log.push("stop"),
      permissions: {
        hasPending: () => pending,
        approveSelected: () => log.push("approve"),
        denySelected: () => log.push("deny"),
        deferSelected: () => log.push("defer"),
      },
      resolve: (id, c) => log.push("resolve:" + id + ":" + c),
      brain: {
        ask: async (t, sid) => {
          log.push("brain:" + t + ":" + (sid || "new"));
          return { text: "answer", sessionId: "S1" };
        },
      },
    };
    const vs = new VoiceSession(deps);
    // render an ask → tracked + spoken
    vs.render({
      id: "r1",
      kind: "ask",
      speakable: "Prepare a briefing?",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
    });
    ck("render speaks the alert", log.includes("speak:Prepare a briefing?"));
    // answer it by voice
    await vs.handleUtterance("yes");
    ck("voice resolves the active request", log.includes("resolve:r1:yes"));
    // converse → brain, session captured, then reused
    await vs.handleUtterance("any meetings today");
    ck(
      "converse calls brain (new session)",
      log.includes("brain:any meetings today:new"),
    );
    ck("speaks the brain answer", log.includes("speak:answer"));
    await vs.handleUtterance("list them");
    ck("second turn reuses session S1", log.includes("brain:list them:S1"));
    // permission path
    pending = true;
    await vs.handleUtterance("approve");
    ck("approve drives permission verb", log.includes("approve"));
    // stop
    await vs.handleUtterance("stop");
    ck("stop barges in", log.filter((x) => x === "stop").length >= 1);
    console.log("RESULT: " + (pass ? "ALL PASS" : "FAIL"));
    process.exit(pass ? 0 : 1);
  })();
  ```
- [ ] Run → fails.
- [ ] GREEN — `src/main/agent/voice/voice-session.ts`:
  ```ts
  import {
    InteractionChannel,
    InteractionRequest,
  } from "../../interaction/broker";
  import { routeUtterance } from "./router";

  export interface VoiceSessionDeps {
    speak: (text: string) => void;
    stopSpeaking: () => void;
    permissions: {
      hasPending: () => boolean;
      approveSelected: () => void;
      denySelected: () => void;
      deferSelected: () => void;
    };
    resolve: (id: string, choiceId: string) => void; // broker.resolve
    brain: {
      ask: (
        text: string,
        sessionId?: string,
      ) => Promise<{ text: string; sessionId?: string }>;
    };
  }

  /** The voice modality as an InteractionBroker channel: speaks alerts, and
   *  turns spoken utterances into in-app actions or a conversational turn. */
  export class VoiceSession implements InteractionChannel {
    readonly id = "voice";
    private active: InteractionRequest | null = null;
    private sessionId: string | undefined;

    constructor(private readonly deps: VoiceSessionDeps) {}

    render(req: InteractionRequest): void {
      if (req.options && req.options.length) this.active = req;
      this.deps.speak(req.speakable);
    }
    dismiss(id: string): void {
      if (this.active?.id === id) this.active = null;
    }

    async handleUtterance(text: string): Promise<void> {
      const decision = routeUtterance(text, {
        hasPendingPermission: this.deps.permissions.hasPending(),
        activeRequest: this.active,
      });
      switch (decision.kind) {
        case "stop":
          this.deps.stopSpeaking();
          return;
        case "control":
          if (decision.verb === "approve")
            this.deps.permissions.approveSelected();
          else if (decision.verb === "deny")
            this.deps.permissions.denySelected();
          else this.deps.permissions.deferSelected();
          this.deps.speak(
            `Okay, ${decision.verb === "approve" ? "approved" : decision.verb === "deny" ? "denied" : "deferred"}.`,
          );
          return;
        case "resolve": {
          const id = decision.id;
          this.active = null;
          this.deps.resolve(id, decision.choiceId);
          return;
        }
        case "converse": {
          const reply = await this.deps.brain.ask(text, this.sessionId);
          if (reply.sessionId) this.sessionId = reply.sessionId;
          this.deps.speak(reply.text);
          return;
        }
      }
    }
  }
  ```
- [ ] Add `VoiceSession`, `VoiceBrain`, `buildVoiceArgs`, `routeUtterance` to `src/main/agent/voice/index.ts` (create the barrel if absent; it already has the `foxy-mcp` exports — keep them).
- [ ] `npm run build:main`, run harness → all PASS. `rm verify-voice-session.cjs`.
- [ ] Commit `feat(voice): VoiceSession channel + utterance orchestration`.

---

## Task 7 — Wire it in `main.ts`

**Files:** Modify `src/main/main.ts`.

- [ ] DISCOVERY: `grep -nE "interactionBroker.registerChannel|__foxyVoiceToken|hookHttpServer|PREP_READ_TOOLS|app.getPath" src/main/main.ts` and confirm `PREP_READ_TOOLS` export: `grep -n "PREP_READ_TOOLS" src/main/agent/meeting-prep/index.ts`.
- [ ] After the Plan-1 voice-token wiring (the `hookHttpServer.setVoiceDataHandler(...)` block), add:
  ```ts
  // Voice core: write the per-launch MCP config, build the brain, and register
  // the VoiceSession as a broker channel when the feature is enabled.
  try {
    const fs = require("fs") as typeof import("fs");
    const { buildVoiceMcpConfig } = require("./agent/voice/foxy-mcp/config");
    const { VoiceBrain, VoiceSession } = require("./agent/voice");
    const { PREP_READ_TOOLS } = require("./agent/meeting-prep");

    const voiceDir = path.join(app.getPath("userData"), "voice");
    if (!fs.existsSync(voiceDir)) fs.mkdirSync(voiceDir, { recursive: true });
    const serverJsPath = path.join(
      __dirname,
      "..",
      "..",
      "..",
      "voice-mcp",
      "server.cjs",
    );
    const mcpConfigPath = path.join(voiceDir, "mcp-config.json");
    fs.writeFileSync(
      mcpConfigPath,
      JSON.stringify(
        buildVoiceMcpConfig(hookHttpServer.getPort(), voiceToken, serverJsPath),
      ),
      "utf-8",
    );

    const FOXY_TOOLS = [
      "mcp__foxy__meetings_today",
      "mcp__foxy__meetings_upcoming",
      "mcp__foxy__meeting_prep_latest",
      "mcp__foxy__pending_items",
    ];
    const VOICE_SYSTEM =
      "You are Foxy's voice. Answer in 1-3 short spoken sentences, no markdown. " +
      "Use the available tools to ground answers in real data (meetings, prep, Slack, Notion, ADO). " +
      "If the answer is a long list, give the count and offer to read it. Say plainly when you couldn't find something.";

    const voiceBrain = new VoiceBrain({
      cwd: voiceDir,
      model: "sonnet",
      tools: [...FOXY_TOOLS, ...PREP_READ_TOOLS],
      mcpConfigPath,
      system: VOICE_SYSTEM,
      maxTurns: 12,
    });
    const voiceSession = new VoiceSession({
      speak: (t: string) => notchWindow.safeSend(IPC.VOICE_SPEAK, t),
      stopSpeaking: () => notchWindow.safeSend(IPC.VOICE_STOP_SPEAKING, null),
      permissions: {
        hasPending: () => permissionManager.hasPending(),
        approveSelected: () => permissionManager.approveSelected(),
        denySelected: () => permissionManager.denySelected(),
        deferSelected: () => permissionManager.deferSelected(),
      },
      resolve: (id: string, choiceId: string) =>
        interactionBroker.resolve(id, choiceId),
      brain: { ask: (text: string, sid?: string) => voiceBrain.ask(text, sid) },
    });

    const applyVoiceEnabled = () => {
      const enabled = settingsManager.get("voiceEnabled") ?? false;
      if (enabled && !interactionBroker.hasChannel("voice")) {
        interactionBroker.registerChannel(voiceSession);
      }
      // (Unregister-on-disable is a later refinement; channel is inert unless
      // utterances arrive, and present/ask still fan out harmlessly.)
    };
    applyVoiceEnabled();
    settingsManager.onChange(applyVoiceEnabled);

    ipcMain.on(IPC.VOICE_UTTERANCE, (_e: unknown, text: string) => {
      void voiceSession.handleUtterance(text);
    });
    ipcMain.on(IPC.VOICE_SET_ENABLED, (_e: unknown, enabled: boolean) => {
      settingsManager.set("voiceEnabled", !!enabled);
    });
  } catch (err) {
    audit.appError?.("voice core init failed", { error: String(err) });
  }
  ```
  Notes: `interactionBroker.hasChannel(id)` exists (broker.ts). `permissionManager.hasPending/approveSelected/denySelected/deferSelected` exist. `notchWindow.safeSend`, `IPC`, `audit`, `path`, `app`, `settingsManager`, `permissionManager`, `interactionBroker` are already imported in main.ts. The whole block is wrapped in try/catch so a voice-init failure can never destabilise startup.
- [ ] `npm run build` → exit 0.
- [ ] Commit `feat(voice): wire VoiceBrain + VoiceSession into main (off by default)`.

---

## Task 8 — Verification (typed-text drive)

**Files:** none (verification + status).

- [ ] The router/resolve/control/stop/converse-dispatch paths are already proven by the Task 3 + Task 6 harnesses (pure + injected-fake). Re-run a fresh combined check if desired.
- [ ] LIVE (manual, needs Foxy running + `claude` CLI authenticated): enable voice (`settingsManager` or a temporary `VOICE_SET_ENABLED`), then drive a typed utterance through `VOICE_UTTERANCE` (e.g. via the devtools console `window.foxy`/IPC, or a temporary trigger) with text "do I have any meetings today" and confirm a `VOICE_SPEAK` event fires carrying a grounded one-sentence answer (proves brain → Foxy MCP → DB end-to-end on the real CLI). Capture the observed answer. ALSO record the exact Slack/Notion/ADO MCP server prefixes from the run (for confirming the allowlist) if not already captured.
- [ ] Update the plan **Status** to `Complete` (note the live step's result). Commit `docs(voice): plan 2 verified`.

---

## Self-review notes (done while writing)

- **Spec coverage:** §4.1 (router/intents/brain/voice-session), §4.4 (VOICE_* IPC), §4.5 (settings), §5–6 (turn flow + router precedence), §7 (claude -p invocation), mic permission (§9). Renderer audio (mic/VAD/Whisper/TTS) is Plan 3.
- **No placeholders:** real code for every logic task; exact harness + commands.
- **Type consistency:** `Option`, `RouterCtx/RouterDecision`, `VoiceArgsOpts`, `VoiceReply`, `VoiceSessionDeps` names align across tasks 2/3/4/5/6/7.
- **No new deps** → no version validation needed.

## Assumptions & checkpoints

- **`--tools` accepts the MCP tool names + reuses `PREP_READ_TOOLS`** (proven by meeting-prep grounding). If `mcp__foxy__*` exact names aren't recognised, fall back to confirming names via a live `tools/list`. (Task 8 checkpoint.)
- **`--mcp-config` via a written JSON file** (not an inline JSON arg) to avoid Windows `shell:true` quoting issues — the brain spawns with `shell:true` on win32 like the existing invoker.
- **`--resume` is cwd-scoped** → brain uses a stable `userData/voice` cwd every turn.
- **Per-turn latency** (~1.5–3 s) acceptance is confirmed live in Task 8; if too slow, revisit `--bare` / model tier.
- **Speaking alerts when enabled:** `VoiceSession.render` speaks every broker present/ask/confirm while registered. If that's too chatty, gate on an active session later (out of v1 scope).
