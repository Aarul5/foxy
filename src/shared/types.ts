export enum TerminalStatus {
  Idle = 'idle',
  Working = 'working',
  WaitingForInput = 'waiting',
  Interrupted = 'interrupted',
  TaskCompleted = 'completed',
}

// ─── Hook Event Types ─────────────────────────────────────────────
export enum HookEventType {
  SessionStart = 'SessionStart',
  SessionEnd = 'SessionEnd',
  UserPromptSubmit = 'UserPromptSubmit',
  AssistantResponse = 'AssistantResponse',
  PreToolUse = 'PreToolUse',
  PostToolUse = 'PostToolUse',
  PostToolUseFailure = 'PostToolUseFailure',
  PermissionRequest = 'PermissionRequest',
  Notification = 'Notification',
  SubagentStart = 'SubagentStart',
  SubagentStop = 'SubagentStop',
  TaskCompleted = 'TaskCompleted',
  Stop = 'Stop',
  StopFailure = 'StopFailure',
  PreCompact = 'PreCompact',
  PostCompact = 'PostCompact',
  ConfigChange = 'ConfigChange',
  WorktreeCreate = 'WorktreeCreate',
  WorktreeRemove = 'WorktreeRemove',
  ExitPlanMode = 'ExitPlanMode',
  AskUserQuestion = 'AskUserQuestion',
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
  type: 'addRules' | 'setMode';
  destination?: 'session' | 'localSettings';
  behavior?: string;
  rules?: Array<{ toolName: string; ruleContent: string }>;
  mode?: string;
  label?: string;
}

export enum PermissionAction {
  Approve = 'approve',
  Deny = 'deny',
  Defer = 'defer',
}

export interface PendingPermission {
  id: string;
  tool_use_id: string;
  toolName: string;
  toolInput: Record<string, any>;
  inputPreview: string;
  sessionId: string;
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
export type NotificationPriority = 'high' | 'normal' | 'low';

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
  resolution?: 'pending' | 'allowed' | 'denied' | 'expired';
}

// ─── Mascot Types ─────────────────────────────────────────────────
export interface MascotCondition {
  input: string;
  op: '==' | '!=' | '>' | '<' | '>=' | '<=';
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
  priority: number;
  speed?: number;
  sound?: { url: string; loop: boolean; volume: number };
}

export interface MascotNode {
  id: string;
  name: string;
  transparentThumbnailUrl?: string;
}

export interface MascotInput {
  name: string;
  type: 'boolean' | 'number' | 'trigger';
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
  inputs: MascotInput[];
}

export interface MascotState {
  currentNodeId: string;
  currentNodeName: string;
  inputs: Record<string, boolean | number>;
  activeEdgeId: string | null;
  isPlaying: boolean;
}

// ─── Session Switcher ─────────────────────────────────────────────
export interface SessionSwitcherEntry {
  id: string;
  projectName: string;
  status: TerminalStatus;
  eventCount: number;
  lastTool?: string;
  isActive: boolean;
}

export type OverlaySize = 'S' | 'M' | 'L' | 'XL';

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

export interface AppSettings {
  showNotch: boolean;
  soundsEnabled: boolean;
  vscodeIntegration: boolean;
  claudeIntegration: boolean;
  globalHotkey: string;
  autoHideDelay: number;
  panelOpacity: number;
  // Hook integration
  hookInstalled: boolean;
  httpPort: number;
  // Overlay & mascot
  overlaySize: OverlaySize;
  activeMascot: string;
  // Notifications
  notificationSoundsEnabled: boolean;
  snoozedUntil: number | null;
  // Permission rules
  permissionRules: Array<{ toolName: string; pattern: string }>;
}

export const DEFAULT_SETTINGS: AppSettings = {
  showNotch: true,
  soundsEnabled: true,
  vscodeIntegration: true,
  claudeIntegration: true,
  globalHotkey: '`',
  autoHideDelay: 2000,
  panelOpacity: 0.95,
  hookInstalled: false,
  httpPort: 49152,
  overlaySize: 'M',
  activeMascot: 'default',
  notificationSoundsEnabled: true,
  snoozedUntil: null,
  permissionRules: [],
};

export interface CheckpointInfo {
  id: string;
  date: string;
  commitHash: string;
  formattedDate: string;
}
