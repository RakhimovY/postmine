

export const CHAT_MODELS = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', inputPerM: 0.10, outputPerM: 0.50 },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', provider: 'openai', inputPerM: 1.00, outputPerM: 5.00 },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: 'openai', inputPerM: 2.00, outputPerM: 10.00 },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', provider: 'google', inputPerM: 1.50, outputPerM: 7.50 },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'google', inputPerM: 3.00, outputPerM: 15.00 },
] as const;

export type ChatModel = (typeof CHAT_MODELS)[number];
export type ChatModelId = ChatModel['id'];

export const CHAT_DEFAULT_MODEL_ID: ChatModelId = 'gpt-6-luna';

/**
 * The direct writes the chat offers only as a preview card and a Confirm (src/lib/mcp/confirmed-action.ts builds each pair;
 * the direct MCP write stays for keys). The chat never offers the direct write itself.
 */
export const CHAT_CONFIRMED_ACTIONS = ['studio_posts_set', 'writer_create', 'writer_update', 'writer_run', 'daily_posts_run',
  'product_create', 'product_add_update', 'memory_save', 'memory_forget', 'media_attach', 'media_detach'] as const;

/** The confirm tools a chat preview card can confirm with (the server checks each token against its own tool). */
export const CHAT_CONFIRM_TOOLS = ['context_confirm', 'queue_slots_confirm', 'schedule_confirm', 'draft_update_confirm', 'unschedule_confirm',
  ...CHAT_CONFIRMED_ACTIONS.map((name) => `${name}_confirm`)] as const;
export type ChatConfirmTool = (typeof CHAT_CONFIRM_TOOLS)[number];

/** The confirm tool of each preview tool a card can show: the card's token confirms with it. Other cards have no action. */
export const CHAT_CONFIRM_TOOL_OF: Readonly<Record<string, ChatConfirmTool>> = {
  context_preview: 'context_confirm',
  product_update: 'context_confirm',
  context_restore: 'context_confirm',
  queue_slots_preview: 'queue_slots_confirm',
  schedule_preview: 'schedule_confirm',
  draft_update_preview: 'draft_update_confirm',
  unschedule_preview: 'unschedule_confirm',
  ...Object.fromEntries(CHAT_CONFIRMED_ACTIONS.map((name) => [`${name}_preview`, `${name}_confirm`])),
};
