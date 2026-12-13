import 'server-only';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ZodError } from 'zod';
import { logError, logEvent } from '@/lib/log';
import { mcpErrorOf, mcpInvalidArguments, mcpUnknownTool, McpToolError } from './errors';
import { mcpRegistry } from './registry';
import { type McpCall, type McpToolRegistration } from './tools';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };

/**
 * One MCP server per request (stateless). Every tool call, including one with invalid arguments or an unknown name,
 * answers `isError` with `code`, `message` and `remedy`, and logs exactly one `[mcp]` line: key id, tool, result, ms.
 * No arguments, no content, no secret.
 */
export function createMcpServer(call: McpCall): McpServer {
  const server = new McpServer({ name: 'postmine', version: '1.0.0' });
  const tools = mcpRegistry(call);
  const byName = new Map<string, McpToolRegistration>(tools.map((tool) => [tool.name, tool]));

  async function run(tool: McpToolRegistration | undefined, name: string, args: unknown): Promise<ToolResult> {
    const started = Date.now();
    const durationMs = () => Date.now() - started;
    try {
      if (!tool) throw mcpUnknownTool();
      const result = await tool.handler(args);
      logEvent('mcp', 'tool_call', { keyId: call.keyId, tool: name, result: 'ok', durationMs: durationMs() });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const mapped = error instanceof ZodError ? mcpInvalidArguments(error.issues) : mcpErrorOf(error);
      const data = { keyId: call.keyId, tool: tool ? name : 'unknown', result: 'error', code: mapped.code, durationMs: durationMs() };
      if (error instanceof McpToolError || error instanceof ZodError) logEvent('mcp', 'tool_call', data);
      else logError('mcp', 'tool_call', error, data);
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(mapped.payload()) }] };
    }
  }

  for (const tool of tools) {
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.input,
      annotations: { readOnlyHint: tool.write !== true },
    }, (args) => run(tool, tool.name, args));
  }
  // The SDK checks arguments against the input schema before any callback and answers a protocol error. Replacing
  // tools/call keeps the schemas for tools/list, and routes every failure through the same mapped isError result.
  server.server.setRequestHandler(CallToolRequestSchema, (request) =>
    run(byName.get(request.params.name), request.params.name, request.params.arguments ?? {}));
  return server;
}
