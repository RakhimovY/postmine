


export interface McpErrorPayload {
  code: string;
  message: string;
  remedy: string;
  /** Numbers the agent needs to act, e.g. the balance on insufficient_credits. Never post content. */
  details?: Record<string, number | string>;
}

export class McpToolError extends Error {
  readonly code: string;
  readonly remedy: string;
  readonly details?: Record<string, number | string>;

  constructor(code: string, message: string, remedy: string, details?: Record<string, number | string>) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
    this.remedy = remedy;
    this.details = details;
  }

  payload(): McpErrorPayload {
    return { code: this.code, message: this.message, remedy: this.remedy, ...(this.details ? { details: this.details } : {}) };
  }
}

const TRY_AGAIN = 'Try again in a minute. If it keeps failing, check PostMine status.';

const ROUTE_ERRORS: Record<string, McpToolError> = {
  unauthorized: new McpToolError('unauthorized', 'This API key is not valid.', 'Check the key in your agent settings, or create a new key in PostMine Account > API keys.'),
  insufficient_scope: new McpToolError('insufficient_scope', 'This API key cannot make this change.', 'Create a key with write access in PostMine Account > API keys.'),
  onboarding_required: new McpToolError('onboarding_required', 'Finish PostMine setup first.', 'Open PostMine and finish onboarding, then retry.'),
  not_found: new McpToolError('not_found', 'That item does not exist or is not yours.', 'Check the id from a list tool and retry.'),
  invalid_body: new McpToolError('invalid_arguments', 'The arguments do not match this tool.', 'Check the tool input schema and retry.'),
  invalid_query: new McpToolError('invalid_arguments', 'The arguments do not match this tool.', 'Check the tool input schema and retry.'),
  invalid_cursor: new McpToolError('invalid_arguments', 'The cursor is not valid.', 'Start again without a cursor.'),
  insufficient_credits: new McpToolError('insufficient_credits', 'Not enough AI credits for this action.', 'Top up AI credits in PostMine Account > Billing, then retry.'),
  reconnect_required: new McpToolError('x_account_reconnect_required', 'Your X account needs to be reconnected.', 'Reconnect X in PostMine Account, then retry.'),
  never_connected: new McpToolError('x_account_not_connected', 'No X account is connected.', 'Connect X in PostMine Account, then retry.'),
  no_workspace: new McpToolError('x_account_not_connected', 'No X account is connected.', 'Connect X in PostMine Account, then retry.'),
   
  invalid_writer: new McpToolError('invalid_arguments', 'The writer settings do not match what PostMine accepts.',
    'Check topic (topic writers), weekday (weekly writers) and authors (Authors writers), then retry.'),
  no_main_product: new McpToolError('product_required', 'This writer needs a main product, and none is set.', 'Set a main product in PostMine Context, then retry.'),
  own_account: new McpToolError('invalid_arguments', 'Your own account cannot be an Authors source.', 'Pick other authors, then retry.'),
  run_in_progress: new McpToolError('run_in_progress', 'This writer already has a run in progress.', 'Check the run with run_get, then retry when it finishes.'),
  conflict: new McpToolError('invalid_transition', 'The post cannot change to that status.', 'Check its status with studio_posts_list, then retry.'),
   
  product_limit: new McpToolError('product_limit', 'This project already has the maximum number of products.', 'Remove a product in PostMine Context, then retry.'),
  invalid_url: new McpToolError('invalid_arguments', 'The product website address is not valid.', 'Send a full website address, such as https://example.com.'),
   
  rate_limited: new McpToolError('rate_limited', 'Too many requests in one minute.', 'Wait a minute, then retry.'),
};

/** The MCP error for a non-2xx route answer. Unknown codes fall back by HTTP status; the body is never echoed. */
export function mcpErrorFromRoute(status: number, body: unknown): McpToolError {
  const code = typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string' ? body.error : '';
  const known = ROUTE_ERRORS[code];
  if (known) return known;
  if (code === 'daily_refresh_limit' && (body as { kind?: unknown }).kind === 'authors') {
     
    const { resetsAt } = body as { resetsAt?: string };
    return new McpToolError('daily_limit_reached', "Today's limit of 20 X author analyses is used up.",
      `Try again after ${resetsAt ?? 'the next UTC midnight'}.`, { limit: 'author_analyses', resetsAt: resetsAt ?? '' });
  }
  if (code === 'daily_refresh_limit') {
     
    const { kind, resetsAt } = body as { kind?: string; resetsAt?: string };
    const label = kind === 'mentions' ? 'Mentions syncs' : 'Feeds refreshes';
    return new McpToolError('daily_limit_reached', `Today's limit of 50 ${label} is used up. It is shared with the website.`,
      `Try again after ${resetsAt ?? 'the next UTC midnight'}.`, { limit: kind === 'mentions' ? 'mentions' : 'feeds', resetsAt: resetsAt ?? '' });
  }
  if (status === 404) return ROUTE_ERRORS.not_found;
  if (status === 400 || status === 409) return ROUTE_ERRORS.invalid_query;
  if (status === 422) return ROUTE_ERRORS.invalid_writer;
  if (status === 401) return ROUTE_ERRORS.unauthorized;
  if (status === 403) return ROUTE_ERRORS.insufficient_scope;
  return new McpToolError('unavailable', 'PostMine could not answer this request right now.', TRY_AGAIN);
}

/** A tool call whose arguments fail the tool's input schema: the first issue names the argument, never its value. */
export function mcpInvalidArguments(issues: readonly { path: readonly PropertyKey[]; message: string }[]): McpToolError {
  const first = issues[0];
  const where = first && first.path.length > 0 ? first.path.map(String).join('.') : 'arguments';
  return new McpToolError('invalid_arguments', `The argument ${where} is not valid: ${first?.message ?? 'the arguments do not match this tool'}.`,
    'Check the tool input schema and retry.');
}

export function mcpUnknownTool(): McpToolError {
  return new McpToolError('unknown_tool', 'There is no PostMine tool with that name.', 'Call tools/list and use one of the names it returns.');
}

/** Anything thrown that is not an MCP error: an unavailable answer, with no detail leaked. */
export function mcpErrorOf(error: unknown): McpToolError {
  return error instanceof McpToolError ? error : new McpToolError('unavailable', 'PostMine could not answer this request right now.', TRY_AGAIN);
}
