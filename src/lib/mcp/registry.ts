import type { McpCall, McpToolRegistration } from './tools';
import { mcpTools } from './tools';
import { mcpWriteTools } from './write-tools';
import { mcpQueueWriteTools } from './queue-tools';
import { mcpContextTools } from './context-tools';
import { mcpAuthorTools } from './author-tools';
import { mcpReplyTools } from './reply-tools';
import { mcpStudioCreateTools } from './studio-create-tools';
import { mcpMemoryTools } from './memory-tools';
import { mcpMediaTools } from './media-tools';
import { actionCardsOf, actionSummaryOf, CONFIRMED_ACTION_NAMES, confirmedActionOf } from './confirmed-action';

 
export function mcpRegistry(call: McpCall): McpToolRegistration[] {
  const base = [...mcpTools(call), ...mcpWriteTools(call), ...mcpQueueWriteTools(call), ...mcpContextTools(call), ...mcpAuthorTools(call), ...mcpReplyTools(call), ...mcpStudioCreateTools(call), ...mcpMemoryTools(call), ...mcpMediaTools(call)];
  // Each direct write named here also has its preview and Confirm pair (the chat offers the pair, never the direct write).
  const pairs = base.filter((reg) => (CONFIRMED_ACTION_NAMES as readonly string[]).includes(reg.name))
    .flatMap((reg) => confirmedActionOf(call, reg, actionSummaryOf(call, reg.name), actionCardsOf(call, reg.name)));
  return [...base, ...pairs];
}
