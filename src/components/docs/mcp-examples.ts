export const PLACEHOLDER = 'YOUR_KEY';
export const AUTHORIZATION = `Bearer ${PLACEHOLDER}`;

export function claudeCodeCommand(server: string) {
  return `claude mcp add --transport http postmine ${server} --header "Authorization: ${AUTHORIZATION}"`;
}

export function claudeDesktopConfig(server: string) {
  return `{
  "mcpServers": {
    "postmine": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${server}", "--header", "Authorization:\${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "${AUTHORIZATION}" }
    }
  }
}`;
}
