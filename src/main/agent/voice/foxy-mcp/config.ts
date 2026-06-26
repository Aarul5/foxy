/** The JSON object passed to `claude -p --mcp-config` (MERGES with the user's servers). */
export function buildVoiceMcpConfig(
  port: number,
  token: string,
  serverJsPath: string,
) {
  return {
    mcpServers: {
      foxy: {
        type: "stdio",
        command: "node",
        args: [serverJsPath],
        env: { FOXY_HTTP_PORT: String(port), FOXY_VOICE_TOKEN: token },
      },
    },
  };
}
