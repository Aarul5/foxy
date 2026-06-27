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
