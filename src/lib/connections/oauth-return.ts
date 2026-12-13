import type { Direction } from '@/lib/agents/content-contracts';
import {
  OAUTH_ERROR_MARKERS,
  OAUTH_RETURN_QUERY_KEYS,
  UUID_PATTERN,
  isOAuthReturnTrigger,
  type OAuthReturnTrigger,
  type PostsWorkspaceView,
} from './oauth-return-contract';
import { createOAuthTerminalOperation, type OAuthTerminalOutcome } from './oauth-operation';

const RECORD_PREFIX = 'pm:oauth-return:v1:';
const READY_PREFIX = 'pm:oauth-return-ready:v1:';
const RECORD_VERSION = 1;
const RETURN_TTL_MS = 10 * 60 * 1000;
export const OAUTH_RETURN_READY_EVENT = 'postmine:oauth-return-ready';

type OAuthDraftRecord = {
  version: typeof RECORD_VERSION;
  conversationId: string;
  nonce: string;
  trigger: OAuthReturnTrigger;
  draft: string;
  createdAt: number;
  status: 'pending' | 'returned' | 'consumed';
  connected: boolean;
};

export type OAuthReturnLocation = {
  view: PostsWorkspaceView;
  direction: Direction;
  conversationId: string;
  postId: string | null;
};

const recordKey = (conversationId: string, nonce: string) => `${RECORD_PREFIX}${conversationId}:${nonce}`;
const readyKey = (conversationId: string) => `${READY_PREFIX}${conversationId}`;

function parseRecord(value: string | null): OAuthDraftRecord | null {
  if (!value) return null;
  try {
    const record = JSON.parse(value) as Partial<OAuthDraftRecord>;
    if (record.version !== RECORD_VERSION || !UUID_PATTERN.test(record.conversationId ?? '') ||
        !UUID_PATTERN.test(record.nonce ?? '') || !isOAuthReturnTrigger(record.trigger) ||
        typeof record.draft !== 'string' || record.draft.length > 25_000 ||
        typeof record.createdAt !== 'number' || Date.now() - record.createdAt > RETURN_TTL_MS ||
        (record.status !== 'pending' && record.status !== 'returned' && record.status !== 'consumed') ||
        typeof record.connected !== 'boolean') {
      return null;
    }
    return record as OAuthDraftRecord;
  } catch {
    return null;
  }
}




/** Recovery actions ask the mounted owner for a fresh nonce instead of replaying the URL carrier. */



function recordFromUrl(url: URL): { conversationId: string; nonce: string; trigger: OAuthReturnTrigger } | null {
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 ? values[0]! : null;
  };
  const conversationId = single('conversation');
  const nonce = single(OAUTH_RETURN_QUERY_KEYS.nonce);
  const trigger = single(OAUTH_RETURN_QUERY_KEYS.trigger);
  if (!conversationId || !UUID_PATTERN.test(conversationId) || !nonce || !UUID_PATTERN.test(nonce) || !isOAuthReturnTrigger(trigger)) return null;
  return { conversationId, nonce, trigger };
}

function storage(): Storage {
  if (typeof window === 'undefined') throw new Error('oauth_return_storage_unavailable');
  return window.sessionStorage;
}

/** Store only the unsent draft in same-origin session storage and return its strict URL carrier. */





/** Mark one callback return consumable by its exact conversation. Replays fail closed. */
export function acceptOAuthReturnFromUrl(url: URL): {
  accepted: boolean;
  succeeded: boolean;
  conversationId: string | null;
  trigger: OAuthReturnTrigger | null;
} {
  const parsed = recordFromUrl(url);
  if (!parsed) return {
    accepted: false,
    succeeded: false,
    conversationId: null,
    trigger: null,
  };
  const key = recordKey(parsed.conversationId, parsed.nonce);
  let existing: OAuthDraftRecord | null;
  try {
    existing = parseRecord(storage().getItem(key));
  } catch {
    const operation = createOAuthTerminalOperation('oauth', 'return_terminal', {
      conversation_id: parsed.conversationId,
      trigger: parsed.trigger,
    });
    operation.finish('failed', 'storage_unavailable');
    return {
      accepted: false,
      succeeded: false,
      conversationId: parsed.conversationId,
      trigger: parsed.trigger,
    };
  }

  const operation = createOAuthTerminalOperation('oauth', 'return_terminal', {
    conversation_id: parsed.conversationId,
    trigger: parsed.trigger,
  });
  try {
    const record = existing;
    if (!record || record.status !== 'pending' || record.trigger !== parsed.trigger) {
      operation.finish('failed', 'nonce_rejected');
      return {
        accepted: false,
        succeeded: false,
        conversationId: parsed.conversationId,
        trigger: parsed.trigger,
      };
    }
    const connectedValues = url.searchParams.getAll('connected');
    const errorValues = url.searchParams.getAll('error');
    const success = connectedValues.length === 1 && errorValues.length === 0 &&
      connectedValues[0] === 'x';
    const callbackFailed = errorValues.length === 1 && connectedValues.length === 0 &&
      OAUTH_ERROR_MARKERS.includes(errorValues[0]! as (typeof OAUTH_ERROR_MARKERS)[number]);
    const callbackCanceled = connectedValues.length === 0 && errorValues.length === 0;
    record.status = 'returned';
    record.connected = success;
    storage().setItem(key, JSON.stringify(record));
    storage().setItem(readyKey(parsed.conversationId), parsed.nonce);
    window.dispatchEvent(new CustomEvent(OAUTH_RETURN_READY_EVENT, { detail: { conversationId: parsed.conversationId } }));
    const outcome: OAuthTerminalOutcome = success ? 'completed' : callbackCanceled ? 'canceled' : 'failed';
    operation.finish(
      outcome,
      success ? `${parsed.trigger}_connected` : callbackFailed ? 'callback_failed' : callbackCanceled ? 'callback_canceled' : 'marker_rejected',
    );
    return {
      accepted: true,
      succeeded: success,
      conversationId: parsed.conversationId,
      trigger: parsed.trigger,
    };
  } catch {
    try {
      storage().removeItem(readyKey(parsed.conversationId));
      storage().removeItem(key);
    } catch {
      // The categorical terminal below is the only safe evidence when storage is unavailable.
    }
    operation.finish('failed', 'storage_unavailable');
    return {
      accepted: false,
      succeeded: false,
      conversationId: parsed.conversationId,
      trigger: parsed.trigger,
    };
  }
}


/** Consume one returned draft. A mounted non-empty value always wins over the captured value. */


export function clearOAuthReturnCarrierFromLocation(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  url.searchParams.delete(OAUTH_RETURN_QUERY_KEYS.trigger);
  url.searchParams.delete(OAUTH_RETURN_QUERY_KEYS.nonce);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}


