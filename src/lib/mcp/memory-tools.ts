import { z } from 'zod';
import { forgetChatMemory, listChatMemory, saveChatMemory } from '@/lib/chat/memory';
import { McpToolError } from './errors';
import { tool, type McpCall, type McpToolRegistration } from './tools';
import { writeTool } from './write-tools';




const TEXT_MAX_LENGTH = 300;

/** The memory of this user, oldest first. */
export function mcpMemoryTools(call: McpCall): McpToolRegistration[] {
  return [
    tool('memory_list', 'The habits PostMine remembers for you (memory), oldest first, each with its id. Read them before you ask a question your habits may already answer, such as how many posts a day you want or when you post.', {}, async () => ({
      memories: (await listChatMemory(call.userId)).map((row) => ({ id: row.id, text: row.text, savedAt: row.createdAt })),
    })),

    writeTool(call, 'memory_save', `Remember one stable working habit of the user, in one short sentence of up to ${TEXT_MAX_LENGTH} characters, such as "Posts 3 times a day, at 9:00 and 18:00" or "Prefers a plain, dry tone". Save only a preference the user stated that should hold in later chats. A one-off request ("make this one shorter") is not a habit. Facts about the product, the audience or the person belong in Context (context_preview), not here. Memory keeps the newest 50 habits: the 51st save drops the oldest.`,
      { text: z.string().trim().min(1).max(TEXT_MAX_LENGTH).describe('The habit, in one short sentence.') },
      async ({ text }) => {
        const id = await saveChatMemory(call.userId, text.replace(/\s+/g, ' '));
        return { response: { id }, targetIds: [id] };
      }),

    writeTool(call, 'memory_forget', 'Remove one saved habit by its id from memory_list, when the user takes it back or it no longer holds.',
      { id: z.uuid().describe('Habit id from memory_list.') },
      async ({ id }) => {
        if (!(await forgetChatMemory(call.userId, id))) {
          throw new McpToolError('not_found', 'That habit does not exist or is not yours.', 'Use an id from memory_list, then retry.');
        }
        return { response: { id, forgotten: true }, targetIds: [id] };
      },
      ({ id }) => [id]),
  ];
}
