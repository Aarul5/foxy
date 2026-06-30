export enum CliProvider {
  ClaudeCode = "claude-code",
  Copilot = "copilot",
  Codex = "codex",
  Gemini = "gemini",
}

export enum TerminalStatus {
  Idle = "idle",
  Working = "working",
  WaitingForInput = "waiting",
  Interrupted = "interrupted",
  TaskCompleted = "completed",
}

// ─── Hook Event Types ─────────────────────────────────────────────
export enum HookEventType {
  // Core session events
  SessionStart = "SessionStart",
  SessionEnd = "SessionEnd",
  UserPromptSubmit = "UserPromptSubmit",
  // Tool events
  PreToolUse = "PreToolUse",
  PostToolUse = "PostToolUse",
  PostToolUseFailure = "PostToolUseFailure",
  // Permission events
  PermissionRequest = "PermissionRequest",
  PermissionDenied = "PermissionDenied",
  // Agent events
  SubagentStart = "SubagentStart",
  SubagentStop = "SubagentStop",
  TeammateIdle = "TeammateIdle",
  // Lifecycle events
  Stop = "Stop",
  StopFailure = "StopFailure",
  TaskCreated = "TaskCreated",
  TaskCompleted = "TaskCompleted",
  Notification = "Notification",
  // Compaction
  PreCompact = "PreCompact",
  PostCompact = "PostCompact",
  // Interactive events
  Elicitation = "Elicitation",
  ElicitationResult = "ElicitationResult",
  // Config / workspace events
  Setup = "Setup",
  ConfigChange = "ConfigChange",
  InstructionsLoaded = "InstructionsLoaded",
  CwdChanged = "CwdChanged",
  FileChanged = "FileChanged",
  WorktreeCreate = "WorktreeCreate",
  WorktreeRemove = "WorktreeRemove",
  // Non-Claude events (used by other CLIs, mapped internally)
  AssistantResponse = "AssistantResponse",
}

export interface HookEvent {
  hook_event_name: string;
  session_id: string;
  timestamp: number;
  cwd?: string;
  permission_mode?: string;
  tool_name?: string;
  tool_input?: Record<string, any>;
  tool_response?: Record<string, any>;
  tool_use_id?: string;
  message?: string;
  terminal_pid?: number;
  shell_pid?: number;
  agent_id?: string;
  permissionSuggestions?: PermissionSuggestion[];
  // Raw data pass-through
  [key: string]: any;
}

export interface PermissionSuggestion {
  type: "addRules" | "setMode";
  destination?: "session" | "localSettings";
  behavior?: string;
  rules?: Array<{ toolName: string; ruleContent: string }>;
  mode?: string;
  label?: string;
}

export enum PermissionAction {
  Approve = "approve",
  Deny = "deny",
  Defer = "defer",
}

export interface PendingPermission {
  id: string;
  tool_use_id: string;
  toolName: string;
  toolInput: Record<string, any>;
  inputPreview: string;
  sessionId: string;
  projectName: string;
  timestamp: number;
  canonicalHash: string;
  suggestions: PermissionSuggestion[];
}

export interface ApprovalRecord {
  id: string;
  toolName: string;
  action: PermissionAction;
  sessionId: string;
  timestamp: number;
  inputPreview: string;
}

// ─── Notification Types ───────────────────────────────────────────
export type NotificationPriority = "high" | "normal" | "low";

export interface NotificationItem {
  id: string;
  type: string;
  priority: NotificationPriority;
  title: string;
  body: string;
  timestamp: number;
  read: boolean;
  color: string;
  sessionId?: string;
  resolution?: "pending" | "allowed" | "denied" | "expired";
  /** Path to a detailed artifact (e.g. a meeting-prep .md) to open on click. */
  filePath?: string;
}

// ─── Mascot Types ─────────────────────────────────────────────────

/** Asset URLs for a mascot state or transition */
export interface MascotAssets {
  /** Static image (opaque background) */
  image?: string;
  /** Static image (transparent background) */
  transparentImage?: string;
  /** Transition video (opaque background, mp4) */
  video?: string;
  /** Transition video (transparent, webm) */
  transparentVideoWebm?: string;
  /** Transition video (transparent, mov/hevc) */
  transparentVideoMov?: string;
  /** Transition video (Android-compatible mp4) */
  transparentVideoAndroid?: string;
  /** Local cached path (set by asset cache after download) */
  localPath?: string;
  /** Local cached video path */
  localVideoPath?: string;
}

export interface MascotCondition {
  input: string;
  op: "==" | "!=" | ">" | "<" | ">=" | "<=";
  value: boolean | number | string;
}

export interface MascotEdge {
  id: string;
  source: string; // node id or "*" for any-state
  target: string;
  isLoop: boolean;
  duration?: number;
  conditions: MascotCondition[];
  videos?: { webm?: string; hevc?: string };
  assets?: MascotAssets;
  priority: number;
  speed?: number;
  sound?: { url: string; loop: boolean; volume: number };
}

export interface MascotNode {
  id: string;
  name: string;
  transparentThumbnailUrl?: string;
  assets?: MascotAssets;
}

export interface MascotInput {
  name: string;
  type: "boolean" | "number" | "trigger";
  default: boolean | number;
  system: boolean;
}

export interface MascotConfig {
  version: string;
  name: string;
  initialNode: string;
  autoPlay: boolean;
  nodes: MascotNode[];
  edges: MascotEdge[];
  inputs?: MascotInput[];
  /** Source format: 'foxy' (native) or 'masko' (imported from masko.ai) */
  sourceFormat?: "foxy" | "masko";
  /** Original Masko JSON (preserved for re-export) */
  rawMaskoJson?: any;
}

export interface MascotState {
  currentNodeId: string;
  currentNodeName: string;
  inputs: Record<string, boolean | number>;
  activeEdgeId: string | null;
  isPlaying: boolean;
  /** Current node's assets for renderer */
  nodeAssets?: MascotAssets;
  /** Active edge's transition assets for renderer */
  edgeAssets?: MascotAssets;
  /** Display name of the model in use (from ~/.claude/settings.json) */
  currentModel?: string;
}

/** Masko.ai export format types */
export interface MaskoAnimation {
  video?: string;
  transparent_video_webm?: string;
  transparent_video_mov?: string;
  transparent_video_android?: string;
}

export interface MaskoItem {
  name: string;
  image?: string;
  transparent_image?: string;
  animations?: MaskoAnimation[];
}

export interface MaskoCollection {
  collection: string;
  items: MaskoItem[];
}

export type OverlaySize = "XXS" | "XS" | "S" | "M" | "L" | "XL";

export interface TerminalSession {
  id: string;
  projectName: string;
  projectPath: string;
  workingDirectory: string;
  hasStarted: boolean;
  status: TerminalStatus;
  generation: number;
  createdAt: number;
}

export interface PersistedSession {
  id: string;
  projectName: string;
  projectPath: string;
  workingDirectory: string;
}

export interface CliIntegrationStatus {
  enabled: boolean;
  installed: boolean;
}

/**
 * Which runtime Claude Code uses to execute Foxy's hook sender.
 *  - "node": runs the .mjs script via `node` (requires Node.js on PATH)
 *  - "powershell": runs the .ps1 script via PowerShell (built into Windows)
 *
 * Default is "node". Users without Node.js on PATH can switch to
 * "powershell" from the tray menu. Both scripts are always written so
 * switching doesn't require a reinstall of files, only a settings.json
 * rewrite.
 */
export type HookRuntime = "node" | "powershell";

export interface AppSettings {
  showNotch: boolean;
  integrations: Record<string, CliIntegrationStatus>;
  globalHotkey: string;
  voiceEnabled: boolean;
  voiceHotkey: string;
  /** TTS engine: "local" = Windows speechSynthesis, "remote" = the TTS API. */
  voiceTtsProvider?: "local" | "remote";
  /** Base URL of the remote TTS API (api-key auth). */
  voiceTtsUrl?: string;
  /** Voice persona for the remote TTS ("instruct" field). */
  voiceTtsInstruct?: string;
  /** Remote TTS output format. */
  voiceTtsFormat?: "mp3" | "wav";
  httpPort: number;
  overlaySize: OverlaySize;
  activeMascot: string;
  notificationSoundsEnabled: boolean;
  snoozedUntil: number | null;
  permissionRules: Array<{ toolName: string; pattern: string }>;
  mascotPosition: { x: number; y: number } | null;
  autoApproveEnabled: boolean;
  autoApproveDelay: number;
  autoExpandAlerts: boolean;
  /** Runtime for Claude Code hook script (node | powershell) */
  hookRuntime?: HookRuntime;
  /** Entra app (client) id for the MS Graph calendar connector. */
  msGraphClientId?: string;
  /** Entra tenant id (or "organizations"/"common") for the MS Graph connector. */
  msGraphTenant?: string;
  /** Auto-sync the calendar on a schedule (off by default). */
  agentCalendarSyncEnabled?: boolean;
  /** Calendar auto-sync interval in minutes. */
  agentCalendarSyncIntervalMin?: number;
  // Deprecated — migrated to integrations
  claudeIntegration?: boolean;
  hookInstalled?: boolean;
}

export const DEFAULT_INTEGRATIONS: Record<string, CliIntegrationStatus> = {
  [CliProvider.ClaudeCode]: { enabled: true, installed: false },
  [CliProvider.Copilot]: { enabled: false, installed: false },
  [CliProvider.Codex]: { enabled: false, installed: false },
  [CliProvider.Gemini]: { enabled: false, installed: false },
};

export const DEFAULT_SETTINGS: AppSettings = {
  showNotch: true,
  integrations: { ...DEFAULT_INTEGRATIONS },
  globalHotkey: "`",
  voiceEnabled: false,
  voiceHotkey: "Shift+V",
  voiceTtsProvider: "local",
  voiceTtsUrl: "https://192.168.1.137:8000",
  voiceTtsInstruct: "female, young adult, moderate pitch, indian accent",
  voiceTtsFormat: "mp3",
  httpPort: 49152,
  overlaySize: "XS",
  activeMascot: "default",
  notificationSoundsEnabled: true,
  snoozedUntil: null,
  permissionRules: [],
  mascotPosition: null,
  autoApproveEnabled: false,
  autoApproveDelay: 20,
  autoExpandAlerts: false,
  hookRuntime: "node",
  agentCalendarSyncEnabled: false,
  agentCalendarSyncIntervalMin: 30,
};
